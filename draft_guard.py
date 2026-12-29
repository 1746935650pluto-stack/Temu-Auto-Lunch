"""Guards for rechecking two specific historical failures before any remote write."""
import re
from decimal import Decimal, InvalidOperation

UNCONFIRMED = '；远端写入结果未确认，未自动重试，请到妙手核查'
SITE_REJECTION = '美国站:请选择店铺运费模板' + UNCONFIRMED
TITLE_BLOCK = 'DeepSeek 返回 HTTP 402' + UNCONFIRMED
MISMATCH = '妙手商品与原快照不一致，已停止以免覆盖已有编辑'
GUARD = '核对旧任务，确认原商品及店铺草稿未变更后仅保存到待发布'


def empty_us_default(item):
    """Some unedited drafts start with just US and no configured shop or stock."""
    return (item.get('publishSiteList') == ['US']
            and not any(item.get(key) for key in ('publishEuSiteList', 'siteWarehouseList',
                       'siteFreightTemplateList', 'siteAndSkuPriceMap'))
            and not any(s.get('siteAndWarehouseIdAndStockMap') for s in (item.get('skuMap') or {}).values()))


def is_review_candidate(row):
    if (row.get('status') != 'needs_review' or not row.get('available', True)
            or row.get('publishAfterSave') or row.get('autoOverrideAttempts') or row.get('skuPrices')):
        return False
    return ((row.get('site') in ('CO', 'PE') and row.get('step') == 'save' and row.get('message') == SITE_REJECTION)
            or (row.get('site') == 'US' and row.get('step') == 'titles' and row.get('message') == TITLE_BLOCK))


def recheck_candidate(row):
    return (row.get('available', True) and row.get('status') == 'needs_input' and row.get('step') in ('claim', 'titles')
            and row.get('message') == MISMATCH and row.get('publishAfterSave') is False
            and not row.get('autoOverrideAttempts') and not row.get('skuPrices'))


def check_history(job):
    """Require the original claim receipt plus either no save or a single explicit rejection."""
    events = job.get('events') or []
    claims = []
    guarded = checked_existing = False
    for e in events:
        if e['step'] == 'queued' and e['status'] == 'queued':
            guarded = e['message'] == GUARD
            checked_existing = False
        if e['step'] == 'claim' and guarded and e['status'] == 'running':
            checked_existing = e['message'] == '已核对原始资料及未保存店铺草稿，沿用现有认领'
        if e['step'] == 'claim' and e['status'] != 'running':
            if checked_existing and e['status'] == 'done':
                checked_existing = False
                continue
            if guarded and e['status'] == 'needs_input' and e['message'] == MISMATCH:
                continue
            claims.append(e['status'])
    saves = [e for e in events if e['step'] == 'save']
    rejected = [e for e in events if e['status'] == 'needs_review']
    if (claims != ['done'] or len(rejected) != 1 or
            any(e['step'] in ('publish', 'complete') or e['status'] in ('interrupted', 'failed', 'canceled')
                for e in events) or job.get('publishAfterSave') or job.get('skuPrices') or
            not is_review_candidate({**job, **rejected[0]})):
        raise ValueError('原任务没有唯一且已确认的认领和拒绝记录，需人工核查')
    if rejected[0]['message'] == SITE_REJECTION:
        if [e['status'] for e in saves] != ['running', 'needs_review']:
            raise ValueError('存在其他保存记录，需人工核查')
    elif saves:
        raise ValueError('标题中断前已有保存记录，需人工核查')


def requested(job):
    # Pick the latest explicit request. Scheduler promotions have status "running".
    for event in reversed(job.get('events') or []):
        if event['step'] == 'queued' and event['status'] == 'queued':
            return event['message'] == GUARD
    return False


def unchanged_attributes(snapshot, site, shop):
    old, live = snapshot.get('attributes'), site.get('attributes')
    if live != shop.get('attributes'):
        return False
    if old == live:
        return True
    # Template IDs can rotate while the category, property, choices, units and order stay put.
    if not isinstance(old, list) or not isinstance(live, list) or not live:
        return False
    # Older workbenches appended refreshed rows to the snapshot on template rotation.
    # Accept only exact copies of current rows alongside their unchanged predecessors.
    if len(old) > len(live):
        extra = len(old) - len(live)
        if extra > len(live) or any(row not in live for row in old[-extra:]):
            return False
        old = old[:-extra]
    if len(old) != len(live):
        return False
    for rows in (old, live):
        if not all(isinstance(a, dict) and a.get('pid') and a.get('refPid') and a.get('name')
                   and a.get('values') and str(a.get('templatePid', '')).isdigit()
                   and int(a['templatePid']) > 0 for a in rows):
            return False
        if len({a['templatePid'] for a in rows}) != len(rows):
            return False
    return all({**a, 'templatePid': b['templatePid']} == b for a, b in zip(old, live))


def verify_draft(job, snapshot, site_item, shop_item):
    check_history(job)
    if not snapshot.get('title') or not snapshot.get('imgUrls') or not snapshot.get('skuMap'):
        raise ValueError('原商品资料不完整，保留原记录')
    if (str(shop_item.get('shopId')) != str(job['shopId']) or not empty_us_default(shop_item) or
            not any(str(r.get('shopId')) == str(job['shopId']) for r in site_item.get('collectBoxDetailShopList') or [])):
        raise ValueError('店铺认领或物流配置已变化，需人工核查')
    if not unchanged_attributes(snapshot, site_item, shop_item):
        raise ValueError(MISMATCH)
    for current in (site_item, shop_item):
        if str(current.get('detailId')) != str(job['detailId']) or any(
                current.get(k) != snapshot.get(k) for k in ('cid','title','multiLanguageTitleMap','skuMap',
                'imgUrls','saleAttributes','sizeCharts','currency','itemNum','goodsLayerDecorationReqs',
                'sizeTemplateId','sizeAttributeValueGroupId','publishSiteList','publishEuSiteList')):
            raise ValueError(MISMATCH)
    return True


def previous_titles(job):
    """Reuse a complete pair only after the exact original draft has been verified."""
    for e in reversed(job.get('events') or []):
        if e['step'] == 'titles' and e['status'] == 'done':
            pair = re.fullmatch(r'中英文标题已生成：中文「(.+?)」；英文「(.+?)」；尚未写入妙手', e['message'])
            if pair:
                return pair.groups()
    return None


def timed_out(row):
    return (row.get('available', True) and row.get('status') == 'needs_review'
            and row.get('step') == 'save' and row.get('publishAfterSave') is False
            and not row.get('autoOverrideAttempts') and not row.get('skuPrices')
            and str(row.get('message')).startswith('MiaoShou returned HTTP 504:')
            and 'httpGatewayTimeout' in row['message'] and row['message'].endswith(UNCONFIRMED))


def check_timeout(job):
    events = job.get('events') or []
    if not timed_out(job) or not events or not previous_titles(job):
        raise ValueError('缺少核查依据，保留原记录')
    last = events[-1]
    if (last['step'] != 'save' or last['status'] != 'needs_review' or last['message'] != job['message']
            or any(e['step'] in ('publish', 'complete') or
                   (e['step'] == 'save' and e['status'] != 'running' and e['message'] != SITE_REJECTION)
                   for e in events[:-1])
            or not any(e['step'] == 'save' and e['status'] == 'running' for e in events[:-1])):
        raise ValueError('存在其他写入记录或状态变化，需人工核查')


def verify_saved(job, source, shop, freight_id, warehouse_id):
    """Verify a save receipt against a live shop read. Never retry a write."""
    check_timeout(job)
    site, shop_id = job['site'], str(job['shopId'])
    titles = (shop.get('title'), (shop.get('multiLanguageTitleMap') or {}).get('en'))
    if (not freight_id or not warehouse_id or not source.get('cid')
            or str(shop.get('detailId')) != str(job['detailId']) or str(shop.get('shopId')) != shop_id
            or str(shop.get('cid')) != str(source['cid']) or shop.get('publishSiteList') != [site]
            or titles != previous_titles(job) or titles[0] == source.get('title')
            or not source.get('imgUrls') or shop.get('imgUrls', [])[:1] != source['imgUrls'][:1]
            or (shop.get('sizeCharts') or []) != (source.get('sizeCharts') or [])
            or not source.get('skuMap') or set(shop.get('skuMap') or {}) != set(source['skuMap'])):
        raise ValueError('回读商品、标题或规格不一致，保留待核查')
    for key, field, expected in [('siteFreightTemplateList', 'freightTemplateId', freight_id),
                                  ('siteWarehouseList', 'warehouseId', warehouse_id)]:
        rows = shop.get(key) or []
        if len(rows) != 1 or (rows[0].get('site'), str(rows[0].get('shopId')), str(rows[0].get(field))) != (
                site, shop_id, str(expected)):
            raise ValueError('回读物流配置不一致，保留待核查')
    for sku in shop['skuMap'].values():
        try:
            same = Decimal(str(sku.get('price'))) == Decimal(str(job['price'])) > 0
        except InvalidOperation:
            same = False
        if not same:
            raise ValueError('回读 SKU 价格不一致，保留待核查')
