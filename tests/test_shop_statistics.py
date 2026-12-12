from contextlib import closing
from datetime import date, datetime
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from daily_statistics import build_report, shop_report
from order_sync import OrderSyncStore
from order_statistics import BEIJING, build_shop_report


class ShopStatisticsTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(); self.addCleanup(folder.cleanup)
        self.root = Path(folder.name); self.path = self.root / 'order_sync.sqlite3'
        self.accounts = [{'id': 1, 'name': 'one'}, {'id': 2, 'name': 'two'}]
        self.query = {'accountId': ['1'], 'start': ['2026-11-10'], 'end': ['2026-11-10']}

    def order(self, key, **values):
        return {'packageId': key, 'orderNo': f'order-{key}', 'shopId': 'a', 'shopName': 'Alpha',
                'orderTime': '2026-11-10 00:00:00', 'itemDetails': [{'quantity': 2}], **values}

    def report(self, **query):
        return shop_report(self.accounts, self.path, {**self.query, **query})

    def test_account_and_shop_id_isolation_and_split_package_deduplication(self):
        OrderSyncStore(self.path).upsert([self.order(1), self.order(2, orderNo='order-1'),
                                        self.order(3, shopId='b', shopName='Beta', orderNo='order-1')])
        OrderSyncStore(self.root / 'order_sync.account-2.sqlite3').upsert([self.order(1, shopName='Other account')])
        report = self.report(); self.assertEqual(report['totals']['orders'], 2)
        self.assertEqual(report['totals']['packages'], 3); self.assertEqual(report['totals']['quantity'], 6)
        self.assertEqual({row['shopName'] for row in report['shops']}, {'Alpha', 'Beta'})
        other = self.report(accountId=['2'])
        self.assertEqual(other['totals']['orders'], 1); self.assertEqual(other['shops'][0]['shopName'], 'Other account')

    def test_beijing_midnight_and_zero_stores_in_range(self):
        OrderSyncStore(self.path).upsert([self.order(1, orderTime='2026-11-09T15:59:59Z'),
                                        self.order(2, shopId='b', shopName='Beta', orderTime='2026-11-09T16:00:00Z')])
        report = self.report(); self.assertEqual(report['totals']['orders'], 1)
        self.assertEqual({row['shopId']: row['orders'] for row in report['shops']}, {'a': 0, 'b': 1})

    def test_history_exceeds_current_list_limit_and_matches_daily_total(self):
        store = OrderSyncStore(self.path); store.upsert([self.order(index) for index in range(1007)])
        self.assertEqual(len(store.list()), 1000)
        self.assertEqual(self.report()['totals']['orders'], 1007)
        daily = build_report(self.accounts, self.root / 'missing.sqlite3', self.path, self.query)
        self.assertEqual(daily['totals']['orders'], self.report()['totals']['orders'])

    def test_history_shop_names_survive_snapshot_replacement(self):
        store = OrderSyncStore(self.path); store.replace_snapshot([self.order(1)])
        store.replace_snapshot([self.order(2, shopId='b', shopName='Beta')])
        store.replace_snapshot([self.order(2, shopId='b', shopName='')])
        self.assertEqual({row['shopName'] for row in self.report()['shops']}, {'Alpha', 'Beta'})
        self.assertEqual(self.report()['totals']['orders'], 2)

    def test_old_history_migration_backfills_names_and_report_remains_readonly(self):
        store = OrderSyncStore(self.path); store.upsert([self.order(1)])
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute('ALTER TABLE order_statistics_history DROP COLUMN shop_name')
        before = self.path.read_bytes()
        self.assertEqual(self.report()['shops'][0]['shopName'], 'Alpha')
        self.assertEqual(self.path.read_bytes(), before)
        OrderSyncStore(self.path)
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute('SELECT shop_name FROM order_statistics_history').fetchone()[0], 'Alpha')

    def test_same_name_distinct_ids_and_missing_ids_do_not_merge_named_shops(self):
        OrderSyncStore(self.path).upsert([self.order(1, shopName='Same'), self.order(2, shopId='b', shopName='Same'),
                                        self.order(3, shopId='', shopName='Named one', orderNo='repeat'),
                                        self.order(4, shopId='', shopName='Named two', orderNo='repeat')])
        report = self.report(); self.assertEqual(len(report['shops']), 4)
        self.assertEqual(len({row['displayName'] for row in report['shops']}), 4)
        self.assertEqual(report['totals']['orders'], 4)
        self.assertEqual(build_report(self.accounts, self.root/'missing.sqlite3', self.path, self.query)['totals']['orders'], 4)
        self.assertTrue(report['warnings'])

    def test_missing_dates_numbers_and_quantities_are_disclosed_without_amount_fields(self):
        OrderSyncStore(self.path).upsert([self.order(1, orderTime='bad'), self.order(2, orderNo='', itemDetails=[]),
                                        self.order(3, shopId='', shopName='')])
        report = self.report(); self.assertEqual(report['totals']['orders'], 2)
        self.assertEqual(report['totals']['quantityMissing'], 1); self.assertEqual(len(report['warnings']), 3)
        self.assertNotIn('amounts', report['totals']); self.assertNotIn('amountMissing', report['totals'])

    def test_empty_account_does_not_create_database_and_invalid_filters_reject(self):
        self.assertEqual(self.report()['shops'], []); self.assertFalse(self.path.exists())
        for query in ({'accountId': ['all']}, {'accountId': ['3']}, {'accountId': ['1','2']},
                      {'start': ['bad']}, {'start': ['2026-01-01']}, {'extra': ['x']}):
            with self.subTest(query=query), self.assertRaises(ValueError):
                self.report(**query)

    def compared(self, start='2026-12-12', end='2026-12-12', history=None, account=1):
        return build_shop_report(self.accounts[account - 1], self.path, date.fromisoformat(start),
                                 date.fromisoformat(end), compare=True, history_start=history,
                                 now=datetime(2026, 12, 12, 10, 0, tzinfo=BEIJING))

    def seed_comparison(self, rows, synced='2026-12-12T09:49:00+08:00', path=None):
        with patch('order_sync.datetime', wraps=datetime) as clock:
            clock.now.return_value = datetime.fromisoformat(synced)
            return OrderSyncStore(path or self.path).upsert(rows)

    def test_same_hour_cutoff_uses_beijing_time_and_counts_split_packages_once(self):
        self.seed_comparison([
            self.order(1, orderTime='2026-12-12T01:45:00Z'),
            self.order(2, orderNo='order-1', orderTime='2026-12-12T09:45:00+08:00'),
            self.order(3, orderTime='2026-12-12T09:49:00+08:00'),
            self.order(4, orderTime='2026-12-05T09:48:59+08:00', shopId='b', shopName='Alpha'),
            self.order(5, orderTime='2026-12-05T09:50:00+08:00'),
        ])
        report = self.compared(history='2026-12-05')
        comparison = report['comparison']
        self.assertEqual((report['totals']['orders'], report['totals']['packages']), (1, 2))
        self.assertEqual(comparison['totals']['orders'], 1)
        self.assertEqual(len(comparison['buckets']), 24)
        self.assertEqual(comparison['buckets'][9]['historyEnd'], '2026-12-05T09:49:00+08:00')
        self.assertIsNone(comparison['buckets'][10]['currentEnd'])
        self.assertIsNone(comparison['buckets'][10]['historyEnd'])
        shops = {row['shopId']: row for row in report['shops']}
        self.assertEqual(shops['a']['currentBuckets'][9]['packages'], 2)
        self.assertEqual(shops['b']['historyBuckets'][9]['orders'], 1)
        self.assertNotEqual(shops['a']['displayName'], shops['b']['displayName'])

    def test_seven_thirty_and_custom_multi_day_align_only_the_final_day(self):
        self.seed_comparison([
            self.order(1, orderTime='2026-10-14T23:59:00+08:00'),
            self.order(2, orderTime='2026-11-12T09:48:00+08:00'),
            self.order(3, orderTime='2026-11-12T09:50:00+08:00'),
            self.order(4, orderTime='2026-11-13T23:59:00+08:00'),
            self.order(5, orderTime='2026-12-12T09:48:00+08:00'),
        ])
        for current, custom, lower, upper, days in (
            ('2026-12-06', None, '2026-11-29', '2026-12-05', 7),
            ('2026-11-13', None, '2026-10-14', '2026-11-12', 30),
            ('2026-12-10', '2026-11-10', '2026-11-10', '2026-11-12', 3),
        ):
            with self.subTest(days=days):
                report = self.compared(start=current, history=custom)
                period = report['comparison']
                self.assertEqual((period['start'], period['end']), (lower, upper))
                self.assertEqual(len(period['buckets']), days)
                self.assertEqual(period['buckets'][-1]['historyEnd'], upper + 'T09:49:00+08:00')
                self.assertEqual(period['buckets'][-1]['currentEnd'], '2026-12-12T09:49:00+08:00')
        report = self.compared(start='2026-11-13')
        self.assertEqual(report['totals']['orders'], 2)
        self.assertEqual(report['comparison']['totals']['orders'], 2)

    def test_completed_dates_keep_full_days_and_compare_only_selected_account(self):
        self.seed_comparison([self.order(1, orderTime='2026-12-09T23:59:00+08:00')])
        self.seed_comparison([self.order(1, orderTime='2026-12-10T23:59:00+08:00')],
                             path=self.root / 'order_sync.account-2.sqlite3')
        report = self.compared('2026-12-10', '2026-12-10', account=2)
        self.assertEqual(report['totals']['orders'], 1)
        self.assertFalse(report['comparison']['historyHasOrders'])
        self.assertEqual(report['comparison']['buckets'][23]['currentEnd'], '2026-12-11T00:00:00+08:00')
        self.assertIsNone(report['comparison']['cutoff'])
        self.assertTrue(report['comparison']['historyStartsBeforeLocalRecords'])

    def test_empty_successful_sync_advances_cutoff_without_losing_retained_orders(self):
        self.seed_comparison([self.order(1, orderTime='2026-12-04T10:00:00+08:00'),
                              self.order(2, orderTime='2026-12-11T08:00:00+08:00')],
                             synced='2026-12-11T21:00:00+08:00')
        previous = self.compared('2026-12-06')
        self.assertTrue(previous['comparison']['waitingForToday'])
        self.assertEqual(len(previous['comparison']['buckets']), 7)
        self.assertIsNone(previous['comparison']['buckets'][-1]['currentEnd'])
        self.seed_comparison([])
        fresh = self.compared()
        self.assertFalse(fresh['comparison']['waitingForToday'])
        self.assertEqual(fresh['comparison']['cutoff'], '2026-12-12T09:49:00+08:00')
        self.assertEqual(fresh['comparison']['totals']['orders'], 1)
        self.assertEqual(fresh['totals']['orders'], 0)
        self.assertEqual(OrderSyncStore(self.path).summary()['count'], 2)

    def test_compare_query_validates_options_and_supported_ranges(self):
        for query in ({'historyStart': ['2026-11-09']}, {'compare': ['1', '1']},
                      {'compare': ['yes']}, {'compare': ['1'], 'historyStart': ['']},
                      {'compare': ['1'], 'historyStart': ['9999-12-31']},
                      {'compare': ['1'], 'start': ['9999-12-31'], 'end': ['9999-12-31']}):
            with self.subTest(query=query), self.assertRaises(ValueError):
                self.report(**query)
        self.assertEqual(self.report(compare=['1'])['comparison']['start'], '2026-11-09')

    def test_date_only_orders_count_in_full_days_but_not_in_an_hour_or_partial_day(self):
        self.seed_comparison([self.order(1, orderTime='2026-12-10'),
                              self.order(2, orderTime='2026-12-12'),
                              self.order(3, orderTime='2026-12-02'),
                              self.order(4, orderTime='2026-12-04')])
        daily = self.compared('2026-12-10', '2026-12-12', history='2026-12-02')
        self.assertEqual(daily['totals']['orders'], 1)
        self.assertEqual(daily['comparison']['totals']['orders'], 1)
        self.assertIn('2 笔订单只有下单日期', ' '.join(daily['warnings']))
        hourly = self.compared(history='2026-12-04')
        self.assertFalse(hourly['comparison']['historyHasOrders'])
        self.assertEqual(hourly['totals']['orders'], 0)
