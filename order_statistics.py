"""Shared read-only order aggregation for account and shop reports."""
from contextlib import closing
from datetime import date, datetime, time, timedelta, timezone
import json
from pathlib import Path
import sqlite3

BEIJING = timezone(timedelta(hours=8))
ORDER_COUNTERS = ('orders', 'packages', 'quantity', 'quantityMissing')


def order_time(value):
    try:
        raw = str(value).strip()
        if raw.replace('.', '', 1).isdigit():
            stamp = float(raw)
            parsed = datetime.fromtimestamp(stamp / 1000 if stamp > 1e11 else stamp, timezone.utc)
        else:
            parsed = datetime.fromisoformat(raw.replace('Z', '+00:00'))
        return parsed.replace(tzinfo=BEIJING) if parsed.tzinfo is None else parsed.astimezone(BEIJING)
    except (ValueError, TypeError, OverflowError, OSError):
        return None


def local_day(value):
    stamp = order_time(value)
    return stamp.date().isoformat() if stamp else None


def read_orders(path):
    return read_order_snapshot(path)[0]


def read_order_snapshot(path):
    """Read all retained rows, with names from old-schema current snapshots."""
    path = Path(path)
    if not path.is_file():
        return [], ''
    with closing(sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True, timeout=2)) as db:
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA query_only=ON')
        db.execute('BEGIN')
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        sync = ''
        if 'order_sync_state' in tables:
            state = db.execute('SELECT succeeded_at FROM order_sync_state WHERE id=1').fetchone()
            sync = state[0] if state else ''
        table = 'order_statistics_history' if 'order_statistics_history' in tables else 'synced_orders'
        if table not in tables:
            return [], sync
        columns = {row[1] for row in db.execute(f'PRAGMA table_info({table})')}
        name_field = 'shop_name' if 'shop_name' in columns else "'' AS shop_name"
        rows = [dict(row) for row in db.execute(f'''SELECT record_key,order_no,shop_id,status,
            amount,currency,ordered_at,item_details,synced_at,{name_field}
            FROM {table} ORDER BY synced_at,record_key''')]
        by_record, by_shop = {}, {}
        if table != 'synced_orders' and 'synced_orders' in tables:
            for row in db.execute("SELECT record_key,shop_id,shop_name FROM synced_orders WHERE shop_name!='' ORDER BY synced_at,record_key"):
                by_record[row['record_key'], row['shop_id']] = row['shop_name']
                if row['shop_id']:
                    by_shop[row['shop_id']] = row['shop_name']
        for row in rows:
            if not row['shop_name']:
                row['shop_name'] = by_record.get((row['record_key'], row['shop_id']), by_shop.get(row['shop_id'], ''))
        return rows, sync


def shop_identity(row):
    shop_id, name = str(row['shop_id'] or '').strip(), str(row['shop_name'] or '').strip()
    return ('id', shop_id) if shop_id else ('name', name) if name else ('unknown', '')


def group_orders(rows):
    grouped = {}
    for row in rows:
        number = str(row['order_no'] or '').strip()
        key = (shop_identity(row), ('order', number) if number else ('package', row['record_key']))
        grouped.setdefault(key, []).append(row)
    return grouped


def package_quantities(packages):
    known = missing = 0
    for package in packages:
        try:
            items = json.loads(package['item_details'] or '[]')
        except (ValueError, TypeError):
            items = []
        if not isinstance(items, list):
            items = []
        values = [item.get('quantity') for item in items if isinstance(item, dict)]
        if items and len(values) == len(items) and all(type(value) is int and value >= 0 for value in values):
            known += sum(values)
        else:
            missing += 1
    return known, missing


def comparison_dates(start, end, history_start, today):
    span = (end - start).days
    try:
        begin = date.fromisoformat(history_start) if history_start else start - timedelta(days=span + 1)
        finish = begin + timedelta(days=span)
    except (ValueError, OverflowError):
        raise ValueError('请选择有效的历史起始日') from None
    if end > today or finish >= today:
        raise ValueError('本期不能超过今天，历史区间需要在今天之前结束')
    return begin, finish


def midnight(day):
    return datetime.combine(day, time(), BEIJING)


def comparison_buckets(start, stop, history_start, history_stop, days, first_day, today):
    hourly = days == 1
    step = timedelta(hours=1) if hourly else timedelta(days=1)
    return [{
        'currentStart': (left := start + index * step).isoformat(),
        'currentEnd': min(left + step, stop).isoformat()
                      if left < stop and (left.date() == today or first_day and left.date() >= first_day) else None,
        'historyStart': (right := history_start + index * step).isoformat(),
        'historyEnd': min(right + step, history_stop).isoformat()
                      if right < history_stop and first_day and right.date() >= first_day else None,
    } for index in range(24 if hourly else days)]


def add_counts(dest, values):
    for key in ORDER_COUNTERS:
        dest[key] += values[key]


def build_shop_report(account, order_path, start, end, *, compare=False, history_start=None, now=None):
    aid = account['id']
    path = Path(order_path) if aid == 1 else Path(order_path).with_name(f'order_sync.account-{aid}.sqlite3')
    now = now or datetime.now(BEIJING)
    history = comparison_dates(start, end, history_start, now.date()) if compare else None
    rows, sync = read_order_snapshot(path)
    last_sync = max((row['synced_at'] for row in rows), default='')
    sync = max(last_sync, sync)
    synced = order_time(sync)
    current_start = midnight(start)
    current_stop = midnight(end + timedelta(days=1)) if end < date.max else datetime.max.replace(tzinfo=BEIJING)
    hourly = start == end
    if history:
        waiting = end == now.date() and (synced is None or synced.date() != end)
        if end == now.date():
            current_stop = midnight(end) if waiting else min(synced, now)
        history_begin = midnight(history[0])
        history_stop = history_begin + (current_stop - current_start)
    first_day = None
    history_has_orders = False
    shops = {}
    for row in rows:
        identity = shop_identity(row)
        shop = shops.setdefault(identity, {'accountId': aid, 'shopId': str(row['shop_id'] or '').strip(),
            'shopKey': str(row['shop_id'] or row['shop_name'] or '').strip(),
            'shopName': '', **dict.fromkeys(ORDER_COUNTERS, 0)})
        if history and 'history' not in shop:
            shop.update(history=dict.fromkeys(ORDER_COUNTERS, 0), currentBuckets={}, historyBuckets={})
        if row['shop_name']:
            shop['shopName'] = str(row['shop_name']).strip()
    missing_dates = missing_numbers = missing_ids = missing_times = 0
    for packages in group_orders(rows).values():
        order = packages[-1]
        raw_timestamp = str(order['ordered_at']).strip()
        ordered = order_time(raw_timestamp)
        if ordered is None:
            missing_dates += 1
            continue
        day = ordered.date()
        if first_day is None or day < first_day:
            first_day = day
        in_current = current_start <= ordered < current_stop
        in_history = bool(history and history_begin <= ordered < history_stop)
        if history and len(raw_timestamp) == 10 and raw_timestamp[4] == '-' and raw_timestamp[7] == '-':
            # A date alone cannot place an order in an hour or before a partial-day cutoff.
            omit_current = in_current and (hourly or (current_stop.time() != time() and day == current_stop.date()))
            omit_history = in_history and (hourly or (history_stop.time() != time() and day == history_stop.date()))
            missing_times += bool(omit_current or omit_history)
            in_current = in_current and not omit_current
            in_history = in_history and not omit_history
        if not (in_current or in_history):
            continue
        shop = shops[shop_identity(order)]
        quantity, missing = package_quantities(packages)
        values = dict(orders=1, packages=len(packages), quantity=quantity, quantityMissing=missing)
        if in_current:
            add_counts(shop, values)
            if history:
                slot = ordered.hour if hourly else (day - start).days
                add_counts(shop['currentBuckets'].setdefault(slot, dict.fromkeys(ORDER_COUNTERS, 0)), values)
        if in_history:
            history_has_orders = True
            slot = ordered.hour if hourly else (day - history[0]).days
            add_counts(shop['history'], values)
            add_counts(shop['historyBuckets'].setdefault(slot, dict.fromkeys(ORDER_COUNTERS, 0)), values)
        missing_numbers += not bool(order['order_no'])
        missing_ids += not bool(order['shop_id'])
    names = {}
    for shop in shops.values():
        shop['shopName'] = shop['shopName'] or (f"店铺 {shop['shopId']}" if shop['shopId'] else '未识别店铺')
        names[shop['shopName']] = names.get(shop['shopName'], 0) + 1
    for shop in shops.values():
        shop['displayName'] = shop['shopName'] + (f"（{shop['shopId'] or '无编号'}）" if names[shop['shopName']] > 1 else '')
    result = sorted(shops.values(), key=lambda row: (-row['orders'], row['shopName'], row['shopKey']))
    warnings = []
    if missing_dates:
        warnings.append(f'{missing_dates} 笔订单缺少有效下单时间，未归入日期统计')
    if missing_times:
        warnings.append(f'{missing_times} 笔订单只有下单日期，未归入小时或未结束时段')
    if missing_numbers:
        warnings.append(f'{missing_numbers} 笔记录缺少订单号，按包裹记录计单')
    if missing_ids:
        warnings.append(f'{missing_ids} 笔订单缺少店铺编号，按名称或未识别店铺归类')
    totals = {key: sum(shop[key] for shop in result) for key in ORDER_COUNTERS}
    report = {'accountId': aid, 'accountName': account['name'], 'start': start.isoformat(), 'end': end.isoformat(),
            'timezone': 'Asia/Shanghai', 'shops': result, 'totals': totals, 'warnings': warnings,
            'lastOrderSync': sync, 'generatedAt': now.isoformat(timespec='seconds')}
    if history:
        history_totals = {key: sum(shop['history'][key] for shop in result) for key in ORDER_COUNTERS}
        report['comparison'] = {
            'start': history[0].isoformat(), 'end': history[1].isoformat(),
            'cutoff': current_stop.isoformat(timespec='seconds') if end == now.date() and not waiting else None,
            'hourly': hourly, 'waitingForToday': waiting, 'historyHasOrders': history_has_orders,
            'historyStartsBeforeLocalRecords': bool(first_day and history[0] < first_day),
            'currentStartsBeforeLocalRecords': bool(first_day and start < first_day),
            'totals': history_totals,
            'buckets': comparison_buckets(current_start, current_stop, history_begin, history_stop,
                                          (end - start).days + 1, first_day, now.date()),
        }
    return report
