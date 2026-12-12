"""Account/day reports from local records. No vendor calls or queue mutations."""
from contextlib import closing
from datetime import date, datetime, time as day_time, timedelta, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path
import sqlite3
import json
from threading import Lock
import time

from event_archive import archive_path
from order_statistics import (BEIJING, local_day, order_time, read_order_snapshot, group_orders,
                              package_quantities, build_shop_report, comparison_dates, midnight)

COUNTERS = ('collected', 'tasks', 'saved', 'submitted', 'editFailed', 'publishFailed',
            'needsInput', 'orders', 'packages', 'quantity', 'quantityMissing', 'amountMissing')


def parameters(query, accounts):
    if set(query) - {'start', 'end', 'accountId'} or any(len(values) != 1 for values in query.values()):
        raise ValueError('统计参数不正确')
    today = datetime.now(BEIJING).date()
    try:
        start = date.fromisoformat(query.get('start', [(today - timedelta(days=6)).isoformat()])[0])
        end = date.fromisoformat(query.get('end', [today.isoformat()])[0])
        if start > end or (end - start).days > 92:
            raise ValueError()
    except (ValueError, TypeError):
        raise ValueError('请选择有效的起止日期，每次最多查询 93 天') from None
    raw_id = query.get('accountId', ['all'])[0]
    if raw_id != 'all':
        if not raw_id.isdigit() or int(raw_id) not in {a['id'] for a in accounts}:
            raise ValueError('统计账号不存在或已删除')
        accounts = [a for a in accounts if a['id'] == int(raw_id)]
    return start, end, accounts


def reader(path):
    connection = sqlite3.connect(Path(path).resolve().as_uri() + '?mode=ro', uri=True, timeout=2)
    connection.row_factory = sqlite3.Row
    connection.execute('PRAGMA query_only=ON')
    return connection


def account_paths(primary, account_id):
    primary = Path(primary)
    base = primary if account_id == 1 else primary.with_name(f'automation_pool.account-{account_id}.sqlite3')
    return (base, *(base.with_name(base.stem + f'.pool-{i}.sqlite3') for i in (2, 3)))


def comparison_parameters(query, accounts):
    keys = {'compare', 'historyStart'}
    if any(len(query[key]) != 1 for key in keys & query.keys()):
        raise ValueError('历史对比参数不正确')
    compare = query.get('compare', [None])[0]
    history_start = query.get('historyStart', [None])[0]
    if compare not in (None, '1') or history_start is not None and (not history_start or compare != '1'):
        raise ValueError('历史对比参数不正确')
    start, end, selected = parameters({k: v for k, v in query.items() if k not in keys}, accounts)
    return start, end, selected, compare == '1', history_start


def build_report(accounts, pool_path, order_path, query, *, now=None):
    start, end, selected, compare, history_start = comparison_parameters(query, accounts)
    now = now or datetime.now(BEIJING).replace(microsecond=0)
    history = comparison_dates(start, end, history_start, now.date()) if compare else None
    ranges = [(start, end)] + ([history] if history else [])
    span = (end - start).days
    dates = [[(first + timedelta(days=i)).isoformat() for i in range(span + 1)] for first, _ in ranges]
    rows = [{(a['id'], day): dict(date=day, accountId=a['id'], accountName=a['name'],
             **dict.fromkeys(COUNTERS, 0), amounts={}) for day in days for a in selected} for days in dates]
    warnings = []
    missing_dates = missing_times = 0
    last_synced = {}
    coverage = {}
    partial_today = bool(history and end == now.date())
    starts = [midnight(first) for first, _ in ranges]
    ends = [midnight(last) + timedelta(days=1) for _, last in ranges]
    if partial_today:
        elapsed = now - midnight(end)
        ends = [midnight(last) + elapsed for _, last in ranges]
    event_bounds = [tuple(d.astimezone(timezone.utc).isoformat(timespec='seconds') for d in pair)
                    for pair in zip(starts, ends)]
    where = ' OR '.join('(created_at>=? AND created_at<?)' for _ in event_bounds)
    args = tuple(value for bounds in event_bounds for value in bounds)
    seen = set()

    def count(account, day, metric, identity, stamp):
        for period, (lower, upper) in enumerate(event_bounds):
            key = (period, account, day, metric, identity)
            if (account, day) in rows[period] and lower <= stamp < upper and key not in seen:
                seen.add(key)
                rows[period][account, day][metric] += 1

    for account in selected:
        aid = account['id']
        for path in account_paths(pool_path, aid):
            if not path.is_file():
                continue
            with closing(reader(path)) as connection:
                for row in connection.execute(f"SELECT detail_id, created_at, date(created_at,'+8 hours') AS day FROM automation_items WHERE {where}", args):
                    count(aid, row['day'], 'collected', row['detail_id'], row['created_at'])
                for row in connection.execute(f"SELECT job_id, created_at, date(created_at,'+8 hours') AS day FROM automation_jobs WHERE {where}", args):
                    count(aid, row['day'], 'tasks', row['job_id'], row['created_at'])
            for events_path in (path, archive_path(path)):
                if not events_path.is_file():
                    continue
                with closing(reader(events_path)) as connection:
                    if events_path != path:
                        tables = {r[0] for r in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                        if not tables:
                            continue
                        if 'event_archive_metadata' not in tables:
                            raise ValueError('历史事件归档缺少来源标识，统计未完成')
                        source = connection.execute("SELECT value FROM event_archive_metadata WHERE key='source_file'").fetchall()
                        if len(source) != 1 or source[0][0] != path.name:
                            raise ValueError('历史事件归档来源不一致，统计未完成')
                    for event in connection.execute(f"""SELECT DISTINCT job_id, created_at, date(created_at,'+8 hours') AS day,
                        CASE WHEN step='save' AND status='done' THEN 'saved'
                             WHEN step='publish' AND status='done' THEN 'submitted'
                             WHEN step='publish' AND status IN ('failed','needs_review','interrupted') THEN 'publishFailed'
                             WHEN status IN ('failed','needs_review','interrupted') THEN 'editFailed'
                             WHEN status='needs_input' THEN 'needsInput' END AS metric
                        FROM automation_job_events WHERE ({where})
                        AND (status IN ('failed','needs_review','interrupted','needs_input')
                             OR (status='done' AND step IN ('save','publish')))""", args):
                        if event['metric']:
                            count(aid, event['day'], event['metric'], event['job_id'], event['created_at'])
        path = Path(order_path) if aid == 1 else Path(order_path).with_name(f'order_sync.account-{aid}.sqlite3')
        orders, sync = read_order_snapshot(path)
        grouped = group_orders(orders)
        sync = max(sync, max((r['synced_at'] for r in orders), default=''))
        if sync:
            last_synced[aid] = sync
        stamp = order_time(sync)
        waiting = partial_today and (stamp is None or stamp.date() != now.date())
        cutoff = None
        order_ends = ends
        if partial_today:
            cutoff = midnight(end) if waiting else min(stamp, now)
            duration = cutoff - midnight(end)
            order_ends = [midnight(last) + duration for _, last in ranges]
        earliest = None
        for packages in grouped.values():
            order = packages[-1]
            raw = str(order['ordered_at']).strip()
            ordered = order_time(raw)
            if ordered is None:
                missing_dates += 1
                continue
            day = ordered.date()
            if earliest is None or day < earliest:
                earliest = day
            lacked_time = False
            for period, (first, last) in enumerate(zip(starts, order_ends)):
                if not first <= ordered < last:
                    continue
                if last.time() != day_time() and day == last.date() and len(raw) == 10 and raw[4] == '-' and raw[7] == '-':
                    lacked_time = True
                    continue
                target = rows[period][aid, day.isoformat()]
                target['orders'] += 1
                target['packages'] += len(packages)
                quantity, missing = package_quantities(packages)
                target['quantity'] += quantity
                target['quantityMissing'] += missing
                try:
                    amount = Decimal(order['amount'])
                    currency = order['currency'].strip().upper()
                    if not amount.is_finite() or abs(amount) > Decimal('1e15') or not currency:
                        raise InvalidOperation()
                    target['amounts'][currency] = target['amounts'].get(currency, Decimal(0)) + amount
                except (InvalidOperation, ValueError):
                    target['amountMissing'] += 1
            missing_times += lacked_time
        if history:
            coverage[aid] = {
                'firstOrderDate': earliest.isoformat() if earliest else None,
                'lastSyncDate': stamp.date().isoformat() if stamp else None,
                'cutoff': cutoff.isoformat(timespec='seconds') if cutoff and not waiting else None,
                'waitingForToday': waiting,
            }
        if any(not order['order_no'] for order in orders):
            warnings.append(f"{account['name']}：部分记录缺少订单号，按包裹记录计单。")
    if missing_dates:
        warnings.append(f'{missing_dates} 笔订单缺少有效下单时间，未归入日期统计。')
    if missing_times:
        warnings.append(f'{missing_times} 笔订单只有下单日期，未归入未结束的时段。')

    def totals_for(which):
        totals = dict.fromkeys(COUNTERS, 0)
        amounts = {}
        for row in rows[which].values():
            for key in COUNTERS:
                totals[key] += row[key]
            for currency, amount in row['amounts'].items():
                amounts[currency] = amounts.get(currency, Decimal(0)) + amount
            row['amounts'] = {key: format(value, '.2f') for key, value in sorted(row['amounts'].items())}
        totals['amounts'] = {key: format(value, '.2f') for key, value in sorted(amounts.items())}
        return totals

    def ordered_rows(which):
        return [rows[which][a['id'], day] for day in reversed(dates[which]) for a in selected]

    report = {'start': start.isoformat(), 'end': end.isoformat(), 'timezone': 'Asia/Shanghai',
            'accounts': [{'id': a['id'], 'name': a['name']} for a in accounts],
            'rows': ordered_rows(0), 'totals': totals_for(0), 'warnings': warnings, 'lastOrderSync': last_synced,
            'generatedAt': now.isoformat(timespec='seconds')}
    if history:
        report['comparison'] = {'start': history[0].isoformat(), 'end': history[1].isoformat(),
                                'rows': ordered_rows(1), 'totals': totals_for(1), 'orderCoverage': coverage,
                                'activityCutoff': now.isoformat(timespec='seconds') if partial_today else None}
    return report


class DailyStatistics:
    def __init__(self):
        self.lock = Lock()
        self.cache = {}

    def invalidate(self, account_id):
        # Serialize with report building so an in-flight old report cannot
        # repopulate the cache after invalidation.
        with self.lock:
            for key in list(self.cache):
                selected = dict(key[3]).get('accountId', ('all',))[0]
                if selected == 'all' or int(selected) == account_id:
                    del self.cache[key]

    def report(self, accounts, pool_path, order_path, query):
        comparison_parameters(query, accounts)
        key = (str(pool_path), str(order_path), tuple((a['id'], a['name']) for a in accounts),
               tuple(sorted((k, tuple(v)) for k, v in query.items())), datetime.now(BEIJING).date())
        with self.lock:
            cached = self.cache.get(key)
            if cached and time.monotonic() - cached[0] < 15:
                return cached[1]
            result = build_report(accounts, pool_path, order_path, query)
            if len(self.cache) >= 8:
                self.cache.clear()
            self.cache[key] = (time.monotonic(), result)
            return result


def shop_report(accounts, order_path, query):
    start, end, selected, compare, history_start = comparison_parameters(query, accounts)
    if query.get('accountId', ['all'])[0] == 'all' or len(selected) != 1:
        raise ValueError('请选择单个妙手账号查看店铺数据')
    return build_shop_report(selected[0], order_path, start, end, compare=compare, history_start=history_start)
