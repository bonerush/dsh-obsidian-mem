// @ts-check

export const CURATION_TRUNCATION_REASONS = Object.freeze([
  'file-budget',
  'time-budget',
  'manifest-budget',
  'manifest-changed',
  'records-missing',
])

export const CURATION_STATE_CODES = Object.freeze([
  'state-unreadable',
  'state-not-a-file',
  'state-corrupt',
  'state-oversize',
  'cursor-invalid',
  'cursor-version',
  'cursor-project',
  'record-invalid',
  'record-version',
  'record-mismatch',
  'changed-invalid',
  'changed-version',
  'changed-project',
  'view-invalid',
  'view-version',
  'view-project',
])

export const CURATION_PROPOSAL_CODES = Object.freeze([
  'proposal-invalid',
  'proposal-version',
  'proposal-mismatch',
  'proposal-state',
  'proposal-kind',
  'proposal-kind-operation',
  'proposal-operation',
  'proposal-conflict',
  'proposal-oversize',
  'proposal-missing',
  'proposal-source-missing',
  'proposal-source-unsafe',
  'proposal-source-unreadable',
  'state-unreadable',
  'state-not-a-file',
  'state-corrupt',
  'state-oversize',
])

export const CURATION_VIEW_CODES = Object.freeze([
  'backfill-incomplete',
  'entry-unusable',
  'view-oversize',
  'view-unwritable',
  'source-changed',
])

export const CURATION_REVIEW_CODES = Object.freeze([
  'review-lock-unavailable',
  'review-recovery-required',
  'proposal-missing',
  'proposal-not-current',
  'proposal-unreadable',
  'review-only',
  'operation-not-executable',
  'operation-invalid',
  'source-changed',
  'source-unsafe',
  'lock-timeout',
  'human-owned',
  'ownership-unproven',
  'ownership-mismatch',
])
