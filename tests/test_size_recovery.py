"""Isolated cross-account recovery and rate-limit checks. No live writes."""
from copy import deepcopy
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

import server
import test_copy_source_repair as harness
from collection_cache import CollectionReadCache
from shared_automation import create_copy_payload
from task_queries import job_failure_metadata
from size_recovery import (ChartReview, LIST_TEMPLATES, REJECTED, TEMPLATE_ERROR,
                           rebind_charts, rejected_template, verify_no_candidate)


def product():
    return {'cid': '123', 'sizeCharts': [{'sizeTemplateSource': 'erp', 'sizeTemplateId': '10',
        'elementIds': [5], 'manualEntryIds': [], 'sizeItems': [{'sizeName': 'M',
        'elementValueList': [{'elementId': 5, 'elementValue': '62.5'}], 'groupIdAndValueMap': {}}]}],
        'saleAttributes': [{'name':'尺码','values':[{'name':'M','skuKey':'m'}]}]}


def read(account, path, params):
    if path == LIST_TEMPLATES:
        assert account == 1 and params == {'cid':123,'isRsync':0}
        return {'minSizeChartNum':1, 'sizeTemplateList':[
            {'sizeTemplateSource':'erp','sizeTemplateId':x} for x in ('20','30')]}
    tid = params['sizeTemplateId']
    assert params['refresh'] == 0 and (account == 2) == (tid == 10)
    return {'sizeTemplateId':str(tid), 'groupId':1, 'sizeSpecMeta':{
            'elementList':[{'id':5,'unit':'cm','name':'腰围','necessary':True}]},
            'sizeCharts':{'elementIds':[5], 'elementIdAndIsRangeMap':{'5':False},
            'sizeItems':[{'sizeName': 'S' if tid==30 else 'M',
                          'elementValueList':[{'elementId':5,'elementValue':'77'}]}]}}


class ChartTests(unittest.TestCase):
    def test_only_id_changes(self):
        before = product()
        result = rebind_charts(before, 2, 1, read)
        self.assertEqual(result['sizeCharts'][0]['sizeTemplateId'], '20')
        result['sizeCharts'][0]['sizeTemplateId'] = '10'
        self.assertEqual(before, product())
        self.assertEqual(result, before)

    def test_no_guessing(self):
        for mode in ('two','column','unit','wrong_id','range','group','empty','unknown'):
            def changed(a, path, b):
                data = read(a,path,b)
                if path == LIST_TEMPLATES:
                    return {} if mode == 'empty' else data
                if a == 1:
                    if mode=='two':
                        data['sizeCharts']['sizeItems'][0]['sizeName']='M'
                    if mode=='column':
                        data['sizeSpecMeta']['elementList'][0]['name']='臀围'
                    if mode=='unit':
                        data['sizeSpecMeta']['elementList'][0]['unit']='in'
                    if mode=='wrong_id':
                        data['sizeTemplateId']='100'
                    if mode=='range':
                        data['sizeCharts']['elementIdAndIsRangeMap']['5']=True
                    if mode=='group':
                        data['groupId']=2
                    if mode=='unknown':
                        data.pop('sizeSpecMeta')
                return data
            with self.subTest(mode=mode), self.assertRaises(ChartReview):
                rebind_charts(product(),2,1,changed)

    def test_source_missing_or_invalid(self):
        for v in ('','NaN','0','-5',None):
            item = product()
            item['sizeCharts'][0]['sizeItems'][0]['elementValueList'][0]['elementValue']=v
            with self.assertRaises(ChartReview):
                rebind_charts(item,2,1,read)
        item = product()
        item['sizeCharts'][0]['sizeItems']=[]
        with self.assertRaises(ChartReview):
            rebind_charts(item,2,1,read)

    def test_unchanged_when_not_migrating(self):
        single = product()
        self.assertIs(single,rebind_charts(single,1,1,None))
        self.assertEqual({},rebind_charts({},1,2,None))

    def test_rejection_is_exact_and_requires_both_records(self):
        row = dict(status='needs_review',message=REJECTED)
        cp = dict(status='needs_review',message=TEMPLATE_ERROR)
        self.assertTrue(rejected_template(row,cp))
        for bad in [None,dict(cp,message='HTTP 504 '+TEMPLATE_ERROR),dict(cp,target_id=8),
                    dict(cp,status='creating'),dict(cp,message='网络超时')]:
            self.assertFalse(rejected_template(row,bad))
        self.assertFalse(rejected_template(dict(row,message=REJECTED+'？'),cp))
        self.assertFalse(rejected_template(dict(row,target_id=123),cp))

    def test_snapshot_and_live_head_must_agree(self):
        with tempfile.TemporaryDirectory() as folder:
            cache=CollectionReadCache(Path(folder)/'cache.sqlite3')
            snapshot=[dict(collectBoxDetailId='1',title='衣服',thumbnail='https://example.org/b.jpg')]
            original=dict(title='裤子',imgUrls=['https://example.org/a.jpg'])
            now=time.time()
            def verify(head=snapshot, after=now-2):
                verify_no_candidate(cache,'t',original,after,head)
            with self.assertRaises(ChartReview):
                verify()
            cache.store_listing('t',snapshot)
            verify()
            for head in ([],[dict(collectBoxDetailId='2')],snapshot+[dict(title='裤子')],
                         snapshot+[dict(thumbnail='https://example.org/a.jpg?v=2')]):
                with self.assertRaises(ChartReview):
                    verify(head)
            with self.assertRaises(ChartReview):
                verify(after=now+10)
            cache.store_listing('t',snapshot+[dict(collectBoxDetailId='3',title='裤子')])
            with self.assertRaises(ChartReview):
                verify()

    def test_guarded_repair_only_once(self):
        case = harness.CopySourceRepairTests()
        case.setUp()
        self.addCleanup(case.doCleanups)
        service=case.service
        p=product()
        case.raw['sizeCharts']=p['sizeCharts']
        case.raw['saleAttributes'].extend(p['saleAttributes'])
        case.raw['skuMap']={';sample;m;':next(iter(case.raw['skuMap'].values()))}
        expected=create_copy_payload(case.raw,[7],'US')
        case.backend.HALF_BOX_LIST='list'
        cache=Mock()
        cache.copy_candidates.return_value=('8',False)
        cache.common_detail_id.return_value=None
        case.backend.collection_read_cache=lambda:cache
        service._chart_read=lambda t,*args:read(*args)
        vendor=case.worker._vendor
        case.worker._vendor=lambda path,b: ({'data':{'detailList':[{'collectBoxDetailId':'8'}]}}
                                           if path=='list' else vendor(path,b))
        with service.db() as db:
            db.execute("INSERT INTO shared_copies VALUES ('key',2,'source',123,1,'target',NULL,'needs_review',?,?)",
                       (json.dumps(expected),TEMPLATE_ERROR))
            db.execute("INSERT INTO shared_transfers (transfer_id,batch_id,payload,status,message,updated) VALUES ('t','b',?,'needs_review',?,?)",
                       (json.dumps(case.transfer),REJECTED,time.time()-10))
        copy=service._copies()[0]
        with self.assertRaises(ValueError):
            service._retry_copy_as_source_payload(case.transfer,copy)
        service.resume_transfer({'confirmation':'RESUME_SHARED_TO_QUEUE','transferId':'t'},launch=False,safe_batch=True)
        with service.db() as db:
            t=json.loads(db.execute("SELECT payload FROM shared_transfers WHERE transfer_id='t'").fetchone()[0])
        cache.copy_candidates.return_value=('8',True)
        with self.assertRaises(ChartReview):
            service._retry_copy_as_source_payload(t,copy)
        cache.copy_candidates.return_value=('8',False)
        self.assertEqual(456,service._retry_copy_as_source_payload(t,copy))
        with self.assertRaises(ValueError):
            service._retry_copy_as_source_payload(t,copy)
        creates=[body['siteCollectItemInfo'] for path,body in case.calls if path=='create']
        self.assertEqual(1,len(creates))
        self.assertEqual('20',creates[0]['sizeCharts'][0]['sizeTemplateId'])
        self.assertEqual(expected['sizeCharts'][0]['sizeItems'],creates[0]['sizeCharts'][0]['sizeItems'])


class TitleRecoveryTests(unittest.TestCase):
    def test_retry_only_limited_reads(self):
        for safe in (True,False):
            error=RuntimeError('Api-Service:请求太频繁，请稍后重试')
            fn=Mock(side_effect=[error,42])
            with patch('server.time.sleep'):
                if safe:
                    self.assertEqual(server.miao_request(fn,9999,retry_safe=True),42)
                else:
                    with self.assertRaises(RuntimeError):
                        server.miao_request(fn,9999,retry_safe=False)
            self.assertEqual(fn.call_count,2 if safe else 1)

    def test_original_per_language(self):
        def polish(text, lang):
            if lang=='zh':
                return '中文已润色'
            raise RuntimeError('DeepSeek 返回 HTTP 500')
        fresh={'title':'中文原标题','multiLanguageTitleMap':{'en':'English original'}}
        note=Mock()
        self.assertEqual(server.automation_titles(Mock(polish_title=polish),fresh,note=note),
                         ('中文已润色','English original'))
        note.assert_called_once()
        for invalid in ['非英文','', 'x'*241,'https://example.org']:
            fresh['multiLanguageTitleMap']['en']=invalid
            with self.assertRaises(RuntimeError):
                server.automation_titles(Mock(polish_title=polish),fresh)

    def test_quota_failure_stops(self):
        fresh={'title':'中文原标题','multiLanguageTitleMap':{'en':'English original'}}
        ai=Mock()
        ai.polish_title.side_effect=RuntimeError('DeepSeek 返回 HTTP 402')
        with self.assertRaises(RuntimeError):
            server.automation_titles(ai,fresh)
        row=dict(status='needs_input',step='titles',message='DeepSeek 返回 HTTP 402')
        self.assertEqual('resume',job_failure_metadata(row)['safeBatchAction'])
        self.assertFalse(job_failure_metadata(dict(row,status='needs_review'))['safeBatchEligible'])
        self.assertFalse(job_failure_metadata(dict(row,step='publish'))['safeBatchEligible'])

