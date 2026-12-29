"""Rebind cross-account size charts without copying another product's measurements."""
from copy import deepcopy
from decimal import Decimal, InvalidOperation
from urllib.parse import urlsplit

from common_recovery import axis

BASE = '/open/v1/product/collect_box/pddkj_choice/collect_box/'
LIST_TEMPLATES = BASE + 'get_size_template_list'
READ_CHART = BASE + 'get_size_charts_by_size_template_id'
TEMPLATE_ERROR = '尺码表模板不存在'
REJECTED = '副本创建结果待核查：' + TEMPLATE_ERROR + '；禁止自动重复创建'


class ChartReview(ValueError):
    def __init__(self, reason):
        super().__init__('尺码表待核对：' + reason)


def rejected_template(row, copy):
    # Only this original, explicit validation response can enter the repair path.
    # A timeout mentioning the same field, a known target or another attempt cannot.
    return bool(copy and row['status'] == 'needs_review' and copy['status'] == 'needs_review'
                and not row.get('target_id') and not copy.get('target_id')
                and row['message'] == REJECTED and copy['message'] == TEMPLATE_ERROR)


def _schema(data, key, columns):
    if not isinstance(data, dict) or str(data.get('sizeTemplateId')) != key[1]:
        return None
    chart = data.get('sizeCharts') or {}
    meta = data.get('sizeSpecMeta') or {}
    if not isinstance(chart, dict) or not isinstance(meta, dict):
        return None
    ids = chart.get('elementIds') or []
    if len(ids) != len(columns) or set(ids) != columns or not data.get('groupId'):
        return None
    info = {e['id']: e for e in meta.get('elementList') or [] if isinstance(e, dict) and e.get('id')}
    ranges = chart.get('elementIdAndIsRangeMap') or {}
    if any(e.get('necessary') and i not in columns for i, e in info.items()):
        return None
    if any(not info.get(i, {}).get('name') or not info[i].get('unit')
           or ranges.get(str(i)) is not False for i in columns):
        return None
    return (str(data['groupId']), sorted((i, info[i]['name'], info[i]['unit']) for i in columns))


def _source_rows(chart, sizes):
    ids = chart.get('elementIds') or []
    columns = set(ids)
    if not columns or len(columns) != len(ids) or chart.get('manualEntryIds'):
        raise ChartReview('尺寸列缺失、重复或包含自定义列，请人工核对')
    rows = chart.get('sizeItems') or []
    if not sizes or len(rows) != len(sizes) or {r.get('sizeName') for r in rows} != sizes:
        raise ChartReview('源尺码表和实际销售尺码未一一对应')
    for row in rows:
        values = row.get('elementValueList') or []
        if (row.get('groupIdAndValueMap') or row.get('groupValueList') or
                len(values) != len(ids) or {v.get('elementId') for v in values} != columns):
            raise ChartReview('源尺码表包含分组或测量列不完整')
        for value in values:
            try:
                number = Decimal(str(value.get('elementValue')))
            except InvalidOperation:
                number = None
            if number is None or not number.is_finite() or number <= 0:
                raise ChartReview('源尺码表包含空白、范围或无效测量值')
    return columns


def _key(template):
    return (template.get('sizeTemplateSource'), str(template.get('sizeTemplateId') or ''))


def rebind_charts(item, source, target, read):
    """Only replace account-bound template references, never the SKU or measurement rows."""
    charts = item.get('sizeCharts') or []
    if not charts or not any(c.get('sizeTemplateId') for c in charts) or source == target:
        return item
    cid = int(item['cid'])
    options = read(target, LIST_TEMPLATES, {'cid': cid, 'isRsync': 0})
    choices = options.get('sizeTemplateList') if isinstance(options, dict) else None
    if not isinstance(choices, list) or not choices:
        raise ChartReview(f'目标账号类目 {cid} 没有可用模板，请先在妙手添加同类目模板')
    if len(charts) < int(options.get('minSizeChartNum') or 0):
        raise ChartReview('源尺码表数量低于目标类目要求')
    keys = {_key(t) for t in choices if isinstance(t, dict)}
    if not keys or any(not k[0] or not k[1].isdigit() or int(k[1]) <= 0 for k in keys):
        raise ChartReview('目标尺码模板列表不完整')
    sizes = [v.get('name') for g in item.get('saleAttributes') or []
             if axis(g) == 'size' for v in g.get('values') or []]
    draft = deepcopy(item)
    used = set()

    def detail(account, key):
        return read(account, READ_CHART, {'cid': cid, 'sizeTemplateSource': key[0],
                    'sizeTemplateId': int(key[1]), 'refresh': 0})

    for chart in draft['sizeCharts']:
        original = _key(chart)
        if original in keys:
            used.add(original)
            continue
        if not original[0] or not original[1].isdigit() or not all(sizes) or len(sizes) != len(set(sizes)):
            raise ChartReview('源模板编号或尺码选项无效')
        columns = _source_rows(chart, set(sizes))
        schema = _schema(detail(source, original), original, columns)
        if not schema:
            raise ChartReview('无法核实源模板的尺码体系、列名或单位')
        if len(keys) > 20:
            raise ChartReview('目标模板过多，需手动选择')
        matches = []
        for key in sorted(keys):
            if key in used or key[0] != original[0]:
                continue
            candidate = detail(target, key)
            if _schema(candidate, key, columns) != schema:
                continue
            labels = [v.get('sizeName') for v in candidate['sizeCharts'].get('sizeItems') or []]
            if len(set(labels)) == len(labels) and set(sizes).issubset(labels):
                matches.append(key)
        if len(matches) != 1:
            raise ChartReview(f'类目 {cid} 有 {len(matches)} 个匹配模板，需唯一覆盖原尺寸列及尺码 ' + '、'.join(sizes))
        replacement = matches[0]
        used.add(replacement)
        chart['sizeTemplateSource'], chart['sizeTemplateId'] = replacement
        if str(draft.get('sizeTemplateId')) == original[1]:
            draft['sizeTemplateId'] = replacement[1]
    if len(used) != len(charts):
        raise ChartReview('多张尺码表对应同一模板，需人工核对')
    return draft


def _image_key(url):
    return urlsplit(str(url or '')).path.rsplit('/', 1)[-1].casefold()


def verify_no_candidate(cache, scope, expected, rejected_at, recent):
    """A complete post-rejection snapshot must overlap the current, newest page."""
    title = str(expected.get('title') or '').strip().casefold()
    image = _image_key((expected.get('imgUrls') or [''])[0])
    if not title or not image or not recent:
        raise ChartReview('目标采集箱或原始商品信息不完整')
    anchor, possible = cache.copy_candidates(scope, rejected_at, title, image)
    if not anchor or anchor not in {str(row.get('collectBoxDetailId')) for row in recent}:
        raise ChartReview('请先完整刷新目标账号采集箱，确认异常后没有生成副本')
    if possible or any(str(row.get('title') or '').strip().casefold() == title
                       or _image_key(row.get('thumbnail')) == image for row in recent):
        raise ChartReview('目标账号已有同标题或同主图商品，请先核对并关联已有副本')
