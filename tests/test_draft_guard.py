import copy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import draft_guard as guard
import server
from automation_pool import AutomationPool
from task_queries import job_failure_metadata
from test_automation_workflow import FakeAI
from test_item_editor import sample_item


TITLES = '中英文标题已生成：中文「测试商品新标题」；英文「Updated English title」；尚未写入妙手'
TIMEOUT = 'MiaoShou returned HTTP 504: {"code":"httpGatewayTimeout"}' + guard.UNCONFIRMED


class DraftGuardTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.pool = AutomationPool(Path(tmp.name) / 'pool.sqlite3')
        self.source = sample_item()
        self.source['imgUrls'] = [f'https://example.com/{n}.jpg' for n in range(5)]
        self.source['multiLanguageTitleMap'] = {'en': 'Original English title'}
        self.pool.put_item(777, 'site', 0, self.source)
        self.job_id = 'a' * 32
        self.shop = dict(copy.deepcopy(self.source), shopId=1234)
        self.writes = []

    def history(self, reason=guard.SITE_REJECTION):
        self.pool.start_job(self.job_id, 777, 1234, 'US' if reason == guard.TITLE_BLOCK else 'CO',
                            price='160', publish_after_save=False)
        update = lambda *args: self.pool.update_job(self.job_id, *args)
        update('claim', 'done', 'claimed')
        if reason == guard.TITLE_BLOCK:
            update('titles', 'needs_review', reason)
        else:
            update('titles', 'done', TITLES)
            update('save', 'running', 'submitted')
            update('save', 'needs_review', reason)
        return self.pool.get_job(self.job_id)

    def prepare(self, item):
        return server._automation_item_for_save(item, 777, 1234, 'CO', '测试商品新标题',
                                                'Updated English title', '11', '22', '160')

    def test_unconfigured_default_only(self):
        self.assertEqual(self.prepare(self.shop)['publishSiteList'], ['CO'])
        self.assertEqual(self.shop['publishSiteList'], ['US'])
        for k, v in [('siteWarehouseList', [{'site': 'US', 'warehouseId': 'w'}]),
                     ('siteFreightTemplateList', [{'site': 'US', 'freightTemplateId': 'f'}]),
                     ('siteAndSkuPriceMap', {'US': {'k': 125}}),
                     ('publishSiteList', ['US', 'PE'])]:
            item = dict(self.shop, **{k: v})
            self.assertIn('US', self.prepare(item)['publishSiteList'])
        self.shop['skuMap'][';sample;']['siteAndWarehouseIdAndStockMap'] = {'US': {'w': 1}}
        self.assertIn('US', self.prepare(self.shop)['publishSiteList'])

    def test_history_guard_refuses_other_saves_and_prior_publication(self):
        job = self.history()
        self.assertEqual(job_failure_metadata(job)['safeBatchAction'], 'retry')
        guard.check_history(job)
        for step, status in [('save', 'done'), ('publish', 'running'), ('claim', 'done'), ('save', 'running')]:
            bad = dict(job, events=job['events'] + [dict(step=step, status=status)])
            with self.assertRaises(ValueError):
                guard.check_history(bad)
        for change in [dict(skuPrices={'k':'12'}), dict(publishAfterSave=True), dict(autoOverrideAttempts=1),
                       dict(site='US'), dict(message='超时'), dict(available=False)]:
            self.assertFalse(job_failure_metadata(dict(job, **change))['safeBatchEligible'])

    def test_title_block_only_before_any_save(self):
        job = self.history(guard.TITLE_BLOCK)
        guard.check_history(job)
        job['events'].append({'step':'save', 'status':'running'})
        with self.assertRaises(ValueError):
            guard.check_history(job)

    def test_changed_shop_or_unconfirmed_claim_stops(self):
        job = self.history()
        self.assertTrue(guard.verify_draft(job, self.source, self.source, self.shop))
        for field, value in [('detailId', 81), ('shopId', 81), ('title', 'different'), ('attributes',[{}]),
                             ('skuMap', {}), ('imgUrls', []), ('siteWarehouseList', [{}])]:
            with self.assertRaises(ValueError):
                guard.verify_draft(job, self.source, self.source, dict(self.shop, **{field:value}))
        with self.assertRaises(ValueError):
            guard.verify_draft(job, self.source, dict(self.source, collectBoxDetailShopList=[]), self.shop)

    def vendor(self, path, payload):
        rows = {server.SHOP_LIST: {'shopList':[{'shopId':1234}]},
                server.HALF_SITES: {'publishSiteOptions':[{'key':'CO'}]},
                server.HALF_CATEGORY_ATTRIBUTE_RULES: {'productAttributeRules':[]},
                server.HALF_FREIGHT: {'shopIdAndFreightTemplateListMap':{'1234':[
                    {'site':'CO', 'templateName':'通用', 'templateId':11}]}},
                server.HALF_WAREHOUSE: {'shopIdAndWarehouseListMap':{'1234':[
                    {'site':'CO', 'warehouseName':'发货', 'warehouseId':22}]}}}
        if path in rows:
            return {'data': rows[path]}
        self.writes.append((path, payload))
        return {'data':{}}

    def recover(self, change_last=False):
        self.history()
        self.pool.retry_job(self.job_id, queue_only=True, guarded=True)
        self.pool.start_next_queued_job()
        self.assertTrue(guard.requested(self.pool.get_job(self.job_id)))
        reads = []
        def read(detail_id, mode, shop_id=0):
            if mode == 'site':
                return copy.deepcopy(self.source)
            reads.append(shop_id)
            if change_last and len(reads)>1:
                return dict(self.shop, title='edited while waiting')
            return copy.deepcopy(self.shop)
        with patch.object(server.time, 'sleep'), patch.object(server, 'bound_logistics', return_value={}):
            server.run_automation_job(self.pool, self.job_id, self.vendor, read, None, FakeAI(), defer_publish=True)
        return self.pool.get_job(self.job_id)

    def test_queued_repair_saves_once_no_reclaim_or_publish(self):
        job = self.recover()
        self.assertEqual(job['status'], 'ready_publish', job['message'])
        self.assertEqual([w[0] for w in self.writes], [server.HALF_SHOP_SAVE])
        outgoing = self.writes[0][1]['shopCollectItemInfo']
        self.assertEqual(outgoing['publishSiteList'], ['CO'])
        self.assertEqual(outgoing['title'], '测试商品新标题')

    def test_last_minute_edit_prevents_write(self):
        job = self.recover(True)
        self.assertIn('快照不一致', job['message'])
        self.assertEqual(self.writes, [])

    def test_timeout_readback_requires_exact_match_and_is_atomic(self):
        job = self.history(TIMEOUT)
        self.assertEqual(job_failure_metadata(job)['safeBatchAction'], 'verify-save')
        saved = self.prepare(self.shop)
        guard.verify_saved(job, self.source, saved, '11', '22')
        for field, value in [('shopId', 9), ('title','different'), ('publishSiteList',['PE']),
                             ('skuMap',{';sample;':{'price':159}}), ('siteWarehouseList',[]),
                             ('sizeCharts',[{}]), ('imgUrls',[])]:
            with self.assertRaises(ValueError):
                guard.verify_saved(job, self.source, dict(saved, **{field:value}), '11', '22')
        with self.assertRaises(ValueError):
            self.pool.confirm_saved_draft(self.job_id, dict(job, updatedAt='changed'))
        self.pool.confirm_saved_draft(self.job_id, job)
        with self.assertRaises(ValueError):
            self.pool.confirm_saved_draft(self.job_id, job)
        updated = self.pool.get_job(self.job_id)
        self.assertEqual(updated['status'], 'ready_publish')
        self.assertEqual([e['status'] for e in updated['events'] if e['step']=='save'],
                         ['running', 'needs_review', 'done'])

    def test_timeout_does_not_enable_resubmission(self):
        job = self.history(TIMEOUT)
        with self.assertRaises(ValueError):
            self.pool.retry_job(self.job_id, queue_only=True, guarded=True)
        for change in [dict(step='publish'), dict(status='failed'), dict(publishAfterSave=True)]:
            with self.assertRaises(ValueError):
                guard.check_timeout(dict(job, **change))

    def test_partitioned_readback_checks_pool_identity(self):
        from partitioned_pool import PartitionedPool
        self.history(TIMEOUT)
        pools = PartitionedPool(self.pool, AutomationPool(self.pool.path.parent / 'other.sqlite3'), 1)
        job = pools.get_job(self.job_id)
        with self.assertRaises(ValueError):
            pools.confirm_saved_draft(self.job_id, dict(job, poolId=2))
        pools.confirm_saved_draft(self.job_id, job)
        self.assertEqual(pools.get_job(self.job_id)['status'], 'ready_publish')

    def test_only_template_pid_may_rotate(self):
        job = self.history()
        attr = {'pid': 3, 'refPid': 11, 'templatePid': 22, 'name': '材质',
                'values': [{'vid': 13, 'name': '棉', 'valueUnit': ''}]}
        old = dict(self.source, attributes=[attr])
        current = dict(self.source, attributes=[dict(attr, templatePid=33)])
        shop = dict(current, shopId=1234)
        self.assertTrue(guard.verify_draft(job, old, current, shop))
        with self.assertRaises(ValueError):
            guard.verify_draft(job, old, old, shop)
        for change in [dict(pid=11), dict(refPid=3), dict(name='棉'), dict(templatePid=''),
                       dict(values=[{'vid': 14, 'name':'棉'}])]:
            live = dict(current, attributes=[dict(attr, **change)])
            with self.assertRaises(ValueError):
                guard.verify_draft(job, old, live, dict(live, shopId=1234))

    def test_guarded_comparison_pause_can_recheck_without_reclaim(self):
        self.history()
        self.pool.retry_job(self.job_id, queue_only=True, guarded=True)
        self.pool.start_next_queued_job()
        self.pool.pause_for_problem(self.job_id, 'claim', guard.MISMATCH)
        paused = self.pool.get_job(self.job_id)
        self.assertEqual(job_failure_metadata(paused)['safeBatchAction'], 'retry')
        queued = self.pool.retry_job(self.job_id, queue_only=True, guarded=True)
        self.assertTrue(guard.requested(queued))
        guard.check_history(queued)

    def test_plain_pause_never_qualifies_for_guarded_repair(self):
        self.history()
        self.pool.pause_for_problem(self.job_id, 'claim', guard.MISMATCH)
        with self.assertRaises(ValueError):
            self.pool.retry_job(self.job_id, queue_only=True, guarded=True)

    def test_rotated_properties_do_not_duplicate_during_second_verification(self):
        attr = {'pid': 3, 'refPid': 11, 'templatePid': 22, 'name': '材质',
                'values': [{'vid': 13, 'name': '棉', 'valueUnit': ''}]}
        original = dict(self.source, attributes=[attr])
        self.pool.put_item(777, 'site', 0, original)
        self.source['attributes'] = [dict(attr, templatePid=44)]
        self.shop['attributes'] = copy.deepcopy(self.source['attributes'])
        job = self.recover()
        self.assertEqual(job['status'], 'ready_publish', job['message'])
        self.assertEqual(self.pool.get_item(777)['item']['attributes'], [attr])
        self.assertEqual([x[0] for x in self.writes], [server.HALF_SHOP_SAVE])
        merged, changed = server.enrich_snapshot_attributes(original, self.source)
        self.assertTrue(changed)
        self.assertTrue(guard.unchanged_attributes(merged, self.source, self.shop))
        merged['attributes'][0]['values'][0]['name'] = '改动'
        self.assertFalse(guard.unchanged_attributes(merged, self.source, self.shop))

    def test_second_verification_pause_is_rechecked_without_claim_or_save(self):
        paused = self.recover(True)
        self.assertTrue(guard.recheck_candidate(paused))
        self.pool.retry_job(self.job_id, queue_only=True, guarded=True)
        self.pool.start_next_queued_job()
        with patch.object(server.time, 'sleep'), patch.object(server, 'bound_logistics', return_value={}):
            server.run_automation_job(self.pool, self.job_id, self.vendor,
                lambda d, mode, s: copy.deepcopy(self.source if mode=='site' else self.shop),
                None, FakeAI(), defer_publish=True)
        self.assertEqual([x[0] for x in self.writes], [server.HALF_SHOP_SAVE])
        self.assertEqual(self.pool.get_job(self.job_id)['status'], 'ready_publish')

