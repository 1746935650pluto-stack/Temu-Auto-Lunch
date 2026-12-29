"""Read-only source facts for MiaoShou half-managed drafts.

The public box uses names as SKU keys. The platform uses opaque skuKey
tokens. Rebuild only the combinations actually returned for this source.
"""
from collections import defaultdict
from copy import deepcopy
from decimal import Decimal, InvalidOperation
import hashlib
import re
from urllib.parse import urlsplit

from attribute_ai import (attribute_for, constrained_rule, hydrate_attributes_from_source,
                          missing_attributes, normalize_values, ordered_rules)

COMMON_DETAIL = '/open/v1/product/common_collect_box/common_collect_box/get_common_collect_box_detail'
REVIEW = '公共采集箱待核对：'
RECOVERABLE = {'服饰商品缺少第二组规格', '服饰颜色规格缺少颜色图', '缺少规格名称和规格属性值'}
AXES = {'颜色': 'color', 'color': 'color', 'colour': 'color',
        '尺码': 'size', '尺寸': 'size', 'size': 'size'}
SIZE_SYSTEMS = {'US': '美码', 'EU': '欧码', 'UK': '英码', 'CN': '中国码'}


class RecoveryReview(ValueError):
    def __init__(self, reason):
        super().__init__(REVIEW + reason)


def axis(row):
    return AXES.get(str(row.get('name') or '').strip().casefold())


def _images(value):
    urls = [*(value.get('imgUrls') or []), value.get('imgUrl')]
    return list(dict.fromkeys(u.strip() for u in urls if isinstance(u, str)
                              and urlsplit(u.strip()).scheme in ('https', 'http') and urlsplit(u.strip()).hostname))


def _missing(item, data):
    groups = item.get('saleAttributes') or []
    context = {'attributes': [*(item.get('attributes') or []), *groups]}
    rules = [rule for raw in data.get('saleAttributeRules') or []
             if axis(raw) and (rule := constrained_rule(context, raw)) is not None]
    missing = {axis(g) for g in groups if axis(g) and not g.get('values')}
    missing.update(axis(r) for r in rules if r.get('required') and
                   not any(axis(g) == axis(r) and g.get('values') for g in groups))
    return missing, rules


def _attributes(item, public, rules):
    facts = defaultdict(set)
    for row in public.get('sourceAttrs') or []:
        if isinstance(row, dict) and isinstance(row.get('value'), str) and row['value'].strip():
            facts[str(row.get('name')).strip()].add(row['value'].strip())
    filled = []
    for raw in ordered_rules(rules):
        name = raw.get('name')
        if name not in facts or raw.get('valueType') != 'SELECT':
            continue
        current = attribute_for(item, raw)
        if current and current.get('values'):
            continue
        rule = constrained_rule(item, raw)
        if not rule:
            continue
        matches = [v for v in rule.get('values') or [] if v.get('name') in facts[name]
                   and v.get('vid') not in (0, '0', None, '')]
        if len(facts[name]) != 1 or len(matches) != 1:
            if rule.get('required'):
                raise RecoveryReview(f'必填属性「{name}」与类目选项不一致，请人工核对')
            continue
        try:
            values = normalize_values([matches[0]], rule)
        except (ValueError, TypeError):
            continue
        if current is None:
            current = {}
            item.setdefault('attributes', []).append(current)
        current.update({k: rule[k] for k in ('name', 'pid', 'refPid', 'templatePid') if k in rule})
        current['values'] = values
        filled.append(name)
    return filled


def _unique(rows, problem):
    if len(rows) != 1:
        raise RecoveryReview(problem)
    return rows[0]


def _choice(rule, name, data, item):
    system = None
    label = name
    if axis(rule) == 'size':
        match = re.fullmatch(r'(US|EU|UK|CN)[ |]+(.+)', name, re.I)
        if match:
            system, label = SIZE_SYSTEMS[match[1].upper()], match[2]
    allowed = {str(g['id']) for g in data.get('sizeAttributeGroupList') or []} if axis(rule) == 'size' else set()
    candidates = []
    for v in rule.get('values') or []:
        group = v.get('group') or {}
        group_id = str(group.get('id') or '')
        if not v.get('vid') or v['vid'] == '0' or (allowed and group_id not in allowed):
            continue
        if system and group.get('name') != system:
            continue
        if not system and group_id and item.get('sizeAttributeValueGroupId') and axis(rule) == 'size':
            if group_id != str(item['sizeAttributeValueGroupId']):
                continue
        if str(v.get('name') or '').strip() in {label, name}:
            candidates.append(v)
    return _unique(candidates, f'{rule["name"]}「{name}」与类目选项无法唯一匹配，请人工确认')


def _restore_groups(item, data, public, missing, rules):
    groups = item['saleAttributes']
    if any(not axis(g) for g in groups) or len({axis(g) for g in groups}) != len(groups):
        raise RecoveryReview('现有销售规格包含其他维度或重名，无法核对 SKU')
    if public.get('saleProp3Map'):
        raise RecoveryReview('原商品含第三组规格，需人工核对 SKU')
    maps = {key: public.get(key + 'Map') or {} for key in ('color', 'size')}
    original = deepcopy(groups)
    tokens, system_ids = {}, set()
    for key, options in maps.items():
        group = next((g for g in groups if axis(g) == key), None)
        if not options and not group and key not in missing:
            continue
        if not options or axis({'name': public.get(key + 'PropName')}) != key:
            raise RecoveryReview('公共采集箱缺少明确的颜色或尺码选项')
        if key not in missing and not group:
            raise RecoveryReview('公共采集箱有额外规格，请核对目标类目')
        names = [str(v.get('name') or '').strip() for v in options.values()]
        if not all(names) or len(set(names)) != len(names):
            raise RecoveryReview('原始规格为空或重名')
        if key in missing:
            rule = _unique([r for r in rules if axis(r) == key], '目标类目缺少唯一的对应规格规则')
            if rule.get('valueType') != 'SELECT' or len(options) > int(rule.get('chooseMaxNum') or 200):
                raise RecoveryReview(f'{rule["name"]}选项数量或类型不符合类目规则')
            if group is None:
                group = {}
                groups.append(group)
            group.update({k: rule[k] for k in ('name', 'pid', 'templatePid', 'refPid', 'parentSpecId') if k in rule})
            group['values'] = []
            seen_ids = set()
            for token, name in zip(options, names):
                choice = _choice(rule, name, data, item)
                if str(choice['vid']) in seen_ids:
                    raise RecoveryReview('不同规格会合并到同一选项')
                seen_ids.add(str(choice['vid']))
                if key == 'size' and choice.get('group'):
                    system_ids.add(str(choice['group']['id']))
                # Stable across shops and copy retries for the same public item.
                identity = f'{public["commonCollectBoxDetailId"]}:{key}:{token}'
                sku_key = hashlib.sha256(identity.encode()).hexdigest()[:8]
                value = {'name': choice['name'], 'vid': choice['vid'], 'skuKey': sku_key}
                if key == 'color':
                    value['imgUrls'] = _images(options[token])
                    if not value['imgUrls']:
                        raise RecoveryReview(f'颜色「{name}」没有对应颜色图')
                group['values'].append(value)
                tokens[key, token] = sku_key
        else:
            old = group['values']
            if len(old) != len(names):
                raise RecoveryReview('现有规格与公共采集箱选项数量不一致')
            for token, name in zip(options, names):
                value = _unique([v for v in old if str(v.get('name') or '').strip() == name],
                                f'无法对应已有规格「{name}」')
                tokens[key, token] = str(value.get('skuKey') or '')
    if len(system_ids) > 1:
        raise RecoveryReview('尺码属于多个尺码体系')
    if system_ids:
        group_id = next(iter(system_ids))
        if item.get('sizeCharts') and str(item.get('sizeAttributeValueGroupId') or '') != group_id:
            raise RecoveryReview('已有尺码表的尺码体系不一致')
        item['sizeAttributeValueGroupId'] = int(group_id)
    if 'size' in missing:
        if data.get('requiredSizeTemplate') and not (item.get('sizeTemplateId') or item.get('collectShowSizeTemplateIds')
                or any(c.get('sizeTemplateId') for c in item.get('sizeCharts') or [])):
            raise RecoveryReview('类目要求绑定尺码模板，请先在目标商品选择模板')
        if data.get('requiredSizeChart') and not item.get('sizeCharts'):
            raise RecoveryReview('类目要求填写尺码表，请先补充实测数据')
        for chart in item.get('sizeCharts') or []:
            sizes = {v['name'] for g in groups if axis(g) == 'size' for v in g['values']}
            if not sizes.issubset({row.get('sizeName') for row in chart.get('sizeItems') or []}):
                raise RecoveryReview('已有尺码表未覆盖恢复后的尺码')
    if '' in tokens.values() or len(set(tokens.values())) != len(tokens):
        raise RecoveryReview('规格键缺失或重复')
    return original, tokens, maps


def _sku_rows(item, public, original, tokens, maps):
    old = {}
    active = [g for g in original if g.get('values')]
    for key, sku in item['skuMap'].items():
        if not key.startswith(';') or not key.endswith(';'):
            raise RecoveryReview('无法识别当前 SKU 键')
        parts = key[1:-1].split(';')
        if not active and not any(parts):
            parts = []
        layout = original if len(parts) == len(original) else active
        if len(layout) != len(parts) or any(t for g,t in zip(layout, parts) if not g.get('values')):
            raise RecoveryReview('当前 SKU 与规格不一致')
        index = tuple(t for t in parts if t)
        if index in old:
            raise RecoveryReview('当前 SKU 不能唯一对应')
        old[index] = sku
    rows, used, used_tokens = {}, set(), set()
    source = public.get('skuMap') or {}
    if not 1 <= len(source) <= 200:
        raise RecoveryReview('原始 SKU 数量不符合要求')
    for key, raw in source.items():
        if not key.startswith(';') or not key.endswith(';'):
            raise RecoveryReview('无法识别原始 SKU 键')
        parts = key[1:-1].split(';')
        if len(parts) == 3 and not parts[-1]:
            parts.pop()
        if len(parts) != 2 or any(bool(maps[k]) != bool(t) for k,t in zip(maps, parts)):
            raise RecoveryReview('原始 SKU 缺少规格或含额外规格')
        selected = {k: tokens[k, t] for k,t in zip(maps, parts) if t}
        used_tokens.update(selected.values())
        index = tuple(selected[axis(g)] for g in active)
        if index not in old:
            raise RecoveryReview('公共采集箱与当前 SKU 无法一一对应')
        used.add(index)
        new_key = ';' + ';'.join(selected[axis(g)] for g in item['saleAttributes']) + ';'
        if new_key in rows:
            raise RecoveryReview('恢复会合并不同 SKU')
        sku = deepcopy(old[index])
        if str(item.get('currency') or 'CNY').upper() != 'CNY':
            raise RecoveryReview('无法确认原始 SKU 币种')
        price = Decimal(str(raw.get('price')))
        if not price.is_finite() or price <= 0:
            raise RecoveryReview('原始 SKU 缺少有效价格')
        sku['price'] = raw['price']
        # Retain platform package fields. Public and platform weight units differ.
        sku.pop('stock', None)
        if raw.get('stock') not in (None, ''):
            qty = Decimal(str(raw['stock']))
            if not qty.is_finite() or qty < 0 or qty != qty.to_integral_value():
                raise RecoveryReview('原始 SKU 库存无效')
            sku['stock'] = int(qty)
        if raw.get('itemNum'):
            sku['itemNum'] = raw['itemNum']
        elif len(source) > len(old) and sku.get('itemNum'):
            raise RecoveryReview('无法把已有货号分配给多个 SKU')
        if 'color' in selected:
            images = _images(maps['color'][parts[0]])
            if images and (not sku.get('imgUrl') or not any(axis(g) == 'color' for g in active)):
                sku['imgUrl'] = images[0]
        rows[new_key] = sku
    item_nums = [str(s['itemNum']) for s in rows.values() if s.get('itemNum')]
    if len(item_nums) != len(set(item_nums)):
        raise RecoveryReview('恢复后的 SKU 货号重复，请人工核对')
    if used != set(old) or used_tokens != set(tokens.values()):
        raise RecoveryReview('原始组合不完整，恢复会遗漏已有 SKU 或规格')
    item['skuMap'] = rows


def recover(item, data, lookup, *, apparel=False, platform_source=None):
    """Return a separate draft and notes, or leave the input completely intact."""
    missing, rules = _missing(item, data)
    groups = item.get('saleAttributes') or []
    if apparel and sum(bool(g.get('values')) for g in groups) < 2:
        missing.update({'color', 'size'} - {axis(g) for g in groups if g.get('values')})
    colors = [v for g in groups if axis(g) == 'color' for v in g.get('values') or [] if not _images(v)]
    product_rules = data.get('productAttributeRules') or []
    if not (missing or colors or missing_attributes(item, product_rules)):
        return item, []
    try:
        try:
            public = lookup()
        except RecoveryReview:
            if missing or apparel or missing_attributes(item, product_rules):
                raise
            # An optional colour thumbnail alone must not stall unrelated jobs.
            return item, ['未读取到可选颜色图，保留原规格']
        if not public:
            if missing:
                raise RecoveryReview('缺少原商品关联或公共采集箱资料，请刷新源账号采集箱并核对规格')
            return item, []
        draft = deepcopy(item)
        if platform_source:
            hydrate_attributes_from_source(draft, platform_source, product_rules)
        filled = _attributes(draft, public, product_rules)
        notes = ['属性 ' + '、'.join(filled)] if filled else []
        if colors and axis({'name': public.get('colorPropName')}) == 'color':
            for group in draft.get('saleAttributes') or []:
                if axis(group) != 'color':
                    continue
                for v in group.get('values') or []:
                    matches = [c for c in (public.get('colorMap') or {}).values() if c.get('name') == v.get('name')]
                    if not _images(v) and len(matches) == 1 and _images(matches[0]):
                        v['imgUrls'] = _images(matches[0])
                        notes.append('颜色图 ' + v['name'])
        if missing:
            missing_now, rules = _missing(draft, data)
            missing.update(missing_now)
            layout = _restore_groups(draft, data, public, missing, rules)
            _sku_rows(draft, public, *layout)
            notes.append(f'按原始组合恢复 {len(draft["skuMap"])} 个 SKU')
        if apparel and any(not _images(v) for g in draft['saleAttributes'] if axis(g) == 'color' for v in g['values']):
            raise RecoveryReview('颜色图不能按原色唯一匹配')
        return (draft, notes) if notes else (item, [])
    except RecoveryReview:
        raise
    except (KeyError, IndexError, TypeError, ValueError, AttributeError, InvalidOperation) as exc:
        raise RecoveryReview('原始规格或价格格式异常，请核对公共采集箱') from exc

