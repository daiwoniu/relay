import type { PendingApprovalDto } from '../../generated/relay-contracts.ts';
import { getApprovalPresentation, getDeclineOnlyApprovalNotice } from './approval-presentation.ts';

export function getApprovalCardModel(input: {
  approval: PendingApprovalDto;
  approvalKey: string;
  orderedIds: string[];
  connected: boolean;
  submitting: boolean;
  detailsExpanded: boolean;
}) {
  const index = Math.max(0, input.orderedIds.indexOf(input.approvalKey));
  const actions = new Set(input.approval.availableActions);
  const accept = actions.has('accept');
  const acceptForSession = actions.has('accept_for_session');
  const decline = actions.has('decline');
  const presentation = getApprovalPresentation({
    kind: input.approval.kind,
    fallbackTitle: input.approval.title,
    details: input.approval.details,
  });
  return {
    kindLabel: presentation.typeLabel,
    purpose: presentation.purpose,
    summary: input.approval.summary,
    positionLabel: `${index + 1} / ${Math.max(input.orderedIds.length, 1)}`,
    responsesDisabled: !input.connected || input.submitting,
    canAccept: accept,
    canAcceptForSession: acceptForSession,
    showAcceptForSession: acceptForSession,
    canDecline: decline,
    hasVisibleActions: accept || acceptForSession || decline,
    declineOnlyNotice: getDeclineOnlyApprovalNotice({ accept, acceptForSession, decline }),
    canViewDetails: true,
    canNavigate: true,
  };
}
