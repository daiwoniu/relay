import {ApiError} from '../../api/client.ts';
import type {AnalyticsFeatureProperties} from '../../../../server/src/analytics/registry';

export function filePreviewFailureReason(error:unknown):NonNullable<AnalyticsFeatureProperties['reasonCode']>{
  if(!(error instanceof ApiError))return 'LOAD_FAILED';
  switch(error.data?.code){
    case 'FILE_PREVIEW_TOO_LARGE': case 'IMAGE_PREVIEW_TOO_LARGE': case 'DOCUMENT_LIMIT_EXCEEDED': return 'LIMIT_REACHED';
    case 'FILE_PREVIEW_UNSUPPORTED': case 'DOCUMENT_FORMAT_UNSUPPORTED': return 'UNSUPPORTED';
    case 'DOCUMENT_TIMEOUT': return 'TIMEOUT';
    case 'DOCUMENT_INVALID': return 'DOCUMENT_INVALID';
    case 'DOCUMENT_ENCRYPTED': return 'DOCUMENT_ENCRYPTED';
    case 'DOCUMENT_CHANGED': return 'DOCUMENT_CHANGED';
  }
  switch(error.status){
    case 0: return 'NETWORK_ERROR';
    case 401: case 403: return 'PERMISSION_DENIED';
    case 404: return 'NOT_FOUND';
    case 408: case 504: return 'TIMEOUT';
    case 429: return 'RATE_LIMITED';
    case 503: return 'UNAVAILABLE';
    default: return 'LOAD_FAILED';
  }
}

export function canAuthorizePreview(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403
    && error.data?.code === 'PATH_NOT_ALLOWED' && error.data?.canForceAccess === true;
}

export function filePreviewFailureOutcome(error: unknown): {
  result: NonNullable<AnalyticsFeatureProperties['result']>;
  reasonCode: NonNullable<AnalyticsFeatureProperties['reasonCode']>;
} {
  if (canAuthorizePreview(error)) return { result: 'rejected', reasonCode: 'PREVIEW_ACCESS_REQUIRED' };
  if (error instanceof ApiError) {
    if (error.status === 401) return { result: 'rejected', reasonCode: 'PREVIEW_SIGN_IN_REQUIRED' };
    if (error.status === 403) return { result: 'rejected', reasonCode: 'PERMISSION_DENIED' };
    if (error.status === 429) return { result: 'throttled', reasonCode: 'RATE_LIMITED' };
  }
  return { result: 'error', reasonCode: filePreviewFailureReason(error) };
}
