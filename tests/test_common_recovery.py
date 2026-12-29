"""Synthetic products only. Both MiaoShou accounts are mocked."""
from copy import deepcopy
import json
import unittest
from unittest.mock import patch

import server
import test_shared_automation as shared
from common_recovery import COMMON_DETAIL, RecoveryReview, recover
from task_queries import failure_category, job_failure_metadata
from test_import_template_preflight import valid_item
from test_automation_workflow import FakeAI


def fixture():
    raw = valid_item()
    raw.update(title='测试上衣', detailId=123, sizeAttributeValueGroupId=2)
    raw['saleAttributes'] = [
        {'name': '颜色', 'values': [{'name': '红色', 'skuKey': 'sample'}]},
        {'name': '尺码', 'values': []}]
    public = dict(commonCollectBoxDetailId='456', sourceAttrs=[{'name': '材质', 'value': '棉'}],
                  sizePropName='尺码', colorPropName='颜色', colorMap={
                      'red': {'name': '红色', 'imgUrl': 'https://example.com/red.jpg'}},
                  sizeMap={'US|4': {'name': 'US 4'}, 'US|5': {'name': 'US 5'}},
                  skuMap={';red;US|4;': {'price': 100, 'stock': 8}, ';red;US|5;': {'price': 210, 'stock': 0}})
    rule = dict(name='尺码', pid=2, refPid=3, templatePid=4, required=True, valueType='SELECT',
                chooseMaxNum=5, values=[{'vid': code, 'name': name, 'group': {'id': '12', 'name': '美码'}}
                                        for code, name in [(17, '4'), (18, '5')]])
    data = {'saleAttributeRules': [rule], 'sizeAttributeGroupList': [{'id': 12, 'name': '美码'}],
            'productAttributeRules': [dict(name='材质', pid=7, refPid=8, templatePid=9,
                required=True, valueType='SELECT', values=[{'vid': 77, 'name': '棉'}])]}
    return raw, public, data


class MappingTests(unittest.TestCase):
    def test_exact_mapping_rebinds_attributes_images_and_stable_keys(self):
        raw, public, data = fixture()
        original = deepcopy(raw)
        draft, notes = recover(raw, data, lambda: public)
        self.assertEqual(raw, original)
        self.assertEqual(draft['attributes'][0]['values'][0]['vid'], 77)
        self.assertEqual(draft['sizeAttributeValueGroupId'], 12)
        self.assertEqual(draft['saleAttributes'][0]['values'][0]['imgUrls'], ['https://example.com/red.jpg'])
        self.assertEqual([v['vid'] for v in draft['saleAttributes'][1]['values']], [17, 18])
        self.assertEqual(len(notes), 3)
        self.assertEqual([v['price'] for v in draft['skuMap'].values()], [100, 210])
        self.assertEqual(recover(raw, data, lambda: public)[0], draft)
        self.assertIs(recover(draft, data, lambda: self.fail('unnecessary read'))[0], draft)

    def test_missing_color_is_recovered_from_real_sparse_pairs_only(self):
        raw, public, data = fixture()
        raw['saleAttributes'] = [{'name': '尺码', 'values': [
            {'skuKey': 'a', 'name': 'US 4'}, {'skuKey': 'b', 'name': 'US 5'}]}]
        sku = next(iter(raw['skuMap'].values()))
        raw['skuMap'] = {';a;': sku, ';b;': deepcopy(sku)}
        public['colorMap']['blue'] = {'name': '蓝色', 'imgUrls': ['https://example.com/blue.jpg']}
        public['skuMap'][';blue;US|5;'] = public['skuMap'].pop(';red;US|5;')
        data['saleAttributeRules'].append(dict(name='颜色', required=True, valueType='SELECT', chooseMaxNum=2,
            values=[{'name': '蓝色', 'vid': 41}, {'name': '红色', 'vid': 42}]))
        draft, _ = recover(raw, data, lambda: public)
        self.assertEqual(len(draft['skuMap']), 2)
        self.assertEqual([v['imgUrl'] for v in draft['skuMap'].values()],
                         ['https://example.com/red.jpg', 'https://example.com/blue.jpg'])

    def test_does_not_guess_or_partially_apply(self):
        for case in ('unknown', 'range', 'duplicate', 'pair', 'missing', 'template', 'third', 'chart', 'bad_price'):
            raw, public, data = fixture()
            original = deepcopy(raw)
            if case == 'unknown':
                public['colorMap']['red']['name'] = '紫色'
            if case == 'range':
                public['sizeMap']['US|4']['name'] = 'US 4.5-5'
            if case == 'duplicate':
                data['saleAttributeRules'][0]['values'].append(dict(data['saleAttributeRules'][0]['values'][0]))
            if case == 'pair':
                public['skuMap'][';red;other;'] = {'price': 10}
            if case == 'missing':
                public = None
            if case == 'template':
                data['requiredSizeTemplate'] = True
            if case == 'third':
                public['saleProp3Map'] = {'x': {}}
            if case == 'chart':
                data['requiredSizeChart'] = True
            if case == 'bad_price':
                public['skuMap'][';red;US|4;']['price'] = None
            with self.subTest(case=case), self.assertRaises(RecoveryReview) as err:
                recover(raw, data, lambda: public)
            self.assertEqual(original, raw)
            row = dict(status='needs_input', step='prepare', message=str(err.exception))
            self.assertEqual(failure_category(**row), 'common_recovery')
            self.assertFalse(job_failure_metadata(row)['safeBatchEligible'])

    def test_real_source_beats_public_when_filling_missing_shop_attribute(self):
        raw, public, data = fixture()
        data['productAttributeRules'][0]['values'].append({'vid': 98, 'name': '麻'})
        source = {'attributes': [{'name': '材质', 'values': [{'name': '麻'}]}]}
        draft, _ = recover(raw, data, lambda: public, platform_source=source)
        self.assertEqual(draft['attributes'][0]['values'][0]['vid'], 98)

    def test_unmatched_required_attribute_is_held(self):
        raw, public, data = fixture()
        public['sourceAttrs'][0]['value'] = '混合'
        with self.assertRaisesRegex(RecoveryReview, '材质'):
            recover(raw, data, lambda: public)

    def test_preserves_existing_product_values_and_exact_image(self):
        raw, public, data = fixture()
        raw['saleAttributes'].pop()
        data['saleAttributeRules'] = []
        raw['attributes'] = [{'name': '材质', 'values': [{'name': '丝'}]}]
        draft, notes = recover(raw, data, lambda: public)
        self.assertEqual(draft['attributes'], raw['attributes'])
        self.assertEqual(notes, ['颜色图 红色'])
        self.assertEqual(draft['skuMap'], raw['skuMap'])


class WorkflowTests(unittest.TestCase):
    request = shared.SharedAutomationTests.request
    stop_server = shared.SharedAutomationTests.stop_server
    request_data = shared.SharedAutomationTests.request_data

    def setUp(self):
        shared.SharedAutomationTests.setUp(self)
        raw, self.public, self.rules = fixture()
        self.remote[1, 123] = raw
        server.automation_pool(1).put_item(123, 'site', 0, raw)
        self.scope = self.service.check_account(1)['scope']
        server.collection_read_cache().store_listing(self.scope, [
            {'collectBoxDetailId': '123', 'commonCollectBoxDetailId': '456', 'title': raw['title']}])
        original = server.MiaoShouClient.post

        def post(client, path, payload):
            if path == COMMON_DETAIL:
                self.assertEqual(client.account_id, 1)
                self.assertEqual(payload, {'commonCollectBoxDetailId': 456})
                self.calls.append((1, path, payload))
                data = {'editCommonCollectBoxDetail': deepcopy(self.public)}
            elif path == server.HALF_CATEGORY_ATTRIBUTE_RULES:
                data = deepcopy(self.rules)
            else:
                return original(client, path, payload)
            return {'result': 'success', 'code': 'success', 'data': data}
        mock = patch.object(server.MiaoShouClient, 'post', post)
        mock.start()
        self.addCleanup(mock.stop)

    def prepare(self, target=2, limit='400'):
        req = dict(self.request_data(targets=((target, 7),)), priceMode='source_multiplier',
                   priceMultiplier='1.5', priceLimit=limit)
        plan = self.service.preview(req)
        self.assertEqual(plan['taskCount'], 1)
        self.assertEqual(plan['transfers'][0]['recoverBeforeCopy'], target == 2)
        self.assertNotIn(COMMON_DETAIL, [path for _,path,_ in self.calls])
        self.service.execute({'previewId': plan['previewId'], 'confirmation': 'SAVE_SHARED_AUTOMATION_BATCH'},
                             launch=False)
        with self.service.db() as db:
            row = db.execute('SELECT * FROM shared_transfers WHERE batch_id=?', (plan['previewId'],)).fetchone()
        self.service.prepare_transfer(row)

    def test_copy_uses_source_account_target_rule_and_frozen_prices(self):
        self.assertIsNone(server.collection_read_cache().common_detail_id(self.service.scope(2), 123))
        self.prepare()
        copies = [p['siteCollectItemInfo'] for _,path,p in self.calls if path == server.HALF_CREATE]
        self.assertEqual(len(copies), 1)
        self.assertNotIn('_publicRecovery', copies[0])
        self.assertEqual(len(copies[0]['skuMap']), 2)
        self.assertEqual(copies[0]['sizeAttributeValueGroupId'], 12)
        job = self.service.job_rows()[0]
        prices = server.automation_pool(2).get_job(job['jobId'])['skuPrices']
        self.assertEqual(set(prices), set(copies[0]['skuMap']))
        self.assertEqual(sorted(map(float, prices.values())), [150, 315])

    def test_reuse_keeps_recovered_stock_without_new_create(self):
        self.prepare()
        with self.service.db() as db:
            payload = json.loads(db.execute('SELECT payload FROM shared_transfers').fetchone()[0])
        payload.pop('recoveredStock')
        self.service._ensure_copy(payload)
        self.assertEqual(sorted(payload['recoveredStock'].values()), [0, 8])
        self.assertEqual([p for _,p,_ in self.calls].count(server.HALF_CREATE), 1)

    def test_copy_blocked_on_price_before_any_reservation(self):
        with self.assertRaisesRegex(ValueError, '申报价超过上限'):
            self.prepare(limit='200')
        self.assertNotIn(server.HALF_CREATE, [path for _,path,_ in self.calls])
        with self.service.db() as db:
            self.assertFalse(db.execute('SELECT 1 FROM shared_copies').fetchone())

    def test_unmatched_source_is_filterable_and_no_copy(self):
        self.public['sizeMap']['US|4']['name'] = 'US 4.5-5'
        with self.assertRaises(RecoveryReview) as err:
            self.prepare()
        with self.service.db() as db:
            transfer_id = db.execute('SELECT transfer_id FROM shared_transfers').fetchone()[0]
        self.service._set_transfer(transfer_id, 'needs_review', str(err.exception))
        page = self.service.listing('jobs', {'taskGroup': ['attention'], 'failureCategory': ['common_recovery']})
        self.assertEqual(page['total'], 1)
        self.assertFalse(page['entries'][0]['safeBatchEligible'])
        self.assertNotIn(server.HALF_CREATE, [path for _,path,_ in self.calls])

    def test_wrong_id_cannot_be_used(self):
        self.public['commonCollectBoxDetailId'] = 999
        with self.assertRaisesRegex(RecoveryReview, 'ID'):
            self.prepare()

    def run_shop(self, limit='400'):
        self.remote[1, 123]['collectBoxDetailShopList'] = [{'shopId': 7}]
        self.prepare(1, limit)
        pool = server.automation_pool(1)
        job = pool.start_next_queued_jobs(1)[0]
        worker = self.service.worker(1)
        server.run_automation_job(pool, job['jobId'], worker._vendor, worker._get_item,
                                  worker._readiness, FakeAI(), defer_publish=True)
        return pool.get_job(job['jobId'])

    def test_same_account_shop_save_no_publish(self):
        job = self.run_shop()
        self.assertEqual(job['status'], 'ready_publish', job['message'])
        saves = [p['shopCollectItemInfo'] for _,path,p in self.calls if path == server.HALF_SHOP_SAVE]
        self.assertEqual(len(saves), 1)
        self.assertEqual(sorted(float(v['price']) for v in saves[0]['skuMap'].values()), [150, 315])
        self.assertEqual(sorted(next(iter(v['siteAndWarehouseIdAndStockMap']['US'].values()))
                                for v in saves[0]['skuMap'].values()), [0, 8])
        self.assertTrue(all('stock' not in v for v in saves[0]['skuMap'].values()))
        self.assertNotIn(server.HALF_PUBLISH, [path for _,path,_ in self.calls])

    def test_same_account_unmatched_stays_on_hold(self):
        self.public['sizeMap']['US|5']['name'] = 'US 5.5-6'
        job = self.run_shop()
        self.assertEqual(job['status'], 'needs_input', job['message'])
        self.assertIn('US 5.5-6', job['message'])
        self.assertNotIn(server.HALF_SHOP_SAVE, [path for _,path,_ in self.calls])

    def test_same_account_blocks_on_restored_price(self):
        job = self.run_shop('200')
        self.assertEqual(job['status'], 'needs_input', job['message'])
        self.assertIn('申报价超过上限', job['message'])
        self.assertNotIn(server.HALF_SHOP_SAVE, [path for _,path,_ in self.calls])

