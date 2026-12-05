import assert from 'node:assert/strict';
import test from 'node:test';
import { filePreviewFailureOutcome, filePreviewFailureReason } from './file-preview-failure.ts';
import { ApiError } from '../../api/client.ts';

test('预览失败只上报结构化原因，对话正文、文件路径和原始错误不进入原因码',()=>{
  assert.equal(filePreviewFailureReason(new ApiError(403,{error:'PRIVATE_SENTINEL',code:'PATH_NOT_ALLOWED'})),'PERMISSION_DENIED');
  assert.equal(filePreviewFailureReason(new ApiError(404,{error:'PRIVATE_SENTINEL'})),'NOT_FOUND');
  assert.equal(filePreviewFailureReason(new ApiError(400,{error:'PRIVATE_SENTINEL',code:'FILE_PREVIEW_TOO_LARGE'})),'LIMIT_REACHED');
  assert.equal(filePreviewFailureReason(new ApiError(408,{error:'PRIVATE_SENTINEL',code:'DOCUMENT_TIMEOUT'})),'TIMEOUT');
  assert.equal(filePreviewFailureReason(new ApiError(400,{error:'PRIVATE_SENTINEL',code:'DOCUMENT_INVALID'})),'DOCUMENT_INVALID');
  assert.equal(filePreviewFailureReason(new Error('PRIVATE_SENTINEL')),'LOAD_FAILED');
});

test('预览区分临时授权、登录失效、权限拒绝和实际加载异常', () => {
  assert.deepEqual(filePreviewFailureOutcome(new ApiError(403,{code:'PATH_NOT_ALLOWED',canForceAccess:true})),
    {result:'rejected',reasonCode:'PREVIEW_ACCESS_REQUIRED'});
  assert.deepEqual(filePreviewFailureOutcome(new ApiError(403,{code:'PATH_NOT_ALLOWED'})),
    {result:'rejected',reasonCode:'PERMISSION_DENIED'});
  assert.deepEqual(filePreviewFailureOutcome(new ApiError(401,null)),
    {result:'rejected',reasonCode:'PREVIEW_SIGN_IN_REQUIRED'});
  assert.deepEqual(filePreviewFailureOutcome(new ApiError(404,null)),
    {result:'error',reasonCode:'NOT_FOUND'});
});
