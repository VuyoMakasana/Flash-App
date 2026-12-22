import React, { useState } from 'react';
import { ApiClient, useNotice } from 'adminjs';
import { Box, H3, Text, TextArea, Label, Button } from '@adminjs/design-system';

// Feed phase 1, PR 3: the form behind "Remove post", "Remove comment",
// "Resolve" and "Remove and resolve" (adminFeedModeration.js), and since the
// Restore PR "Restore post" and "Restore comment". Removing and restoring need
// a reason (kept in admin_actions); resolving needs an outcome, notes are
// optional. The handler checks all of it again.
//
// FI-307: the chat_reports "Resolve" uses this form too (it had none, so it
// could never be resolved). Text is looked up as "<resource>.<action>" first,
// then by the action name.

// One button per outcome, as ReturnDecision.jsx does.
const OUTCOMES = [
  { value: 'reviewed', label: 'Reviewed', help: 'looked at, nothing to do' },
  { value: 'actioned', label: 'Actioned', help: 'dealt with in another way' },
  { value: 'dismissed', label: 'Dismissed', help: 'not a real problem' },
];

const TEXT = {
  removePost: {
    title: 'Remove this post',
    help: 'Customers stop seeing it at once. The store sees "Removed by Flash" and can delete it, but not change it. Nothing is deleted.',
    button: 'Remove post',
  },
  removeComment: {
    title: 'Remove this comment',
    help: 'Customers stop seeing it at once and the post\'s comment count drops. The comment is kept as evidence.',
    button: 'Remove comment',
  },
  restorePost: {
    title: 'Restore this post',
    help: 'Undoes "Remove post": customers see it again (if the store is live and has not deleted it), and the store can edit it again. Reports about it stay as they were resolved.',
    button: 'Restore post',
    variant: 'primary',
  },
  restoreComment: {
    title: 'Restore this comment',
    help: 'Undoes "Remove comment": customers see it again and the post\'s comment count goes back up. Reports about it stay as they were resolved.',
    button: 'Restore comment',
    variant: 'primary',
  },
  removeAndResolve: {
    title: 'Remove and resolve',
    help: 'Removes what this report is about (the comment, or the post for a post report) and resolves the report as actioned.',
    button: 'Remove and resolve',
  },
  'chat_reports.resolve': {
    title: 'Resolve this chat report',
    help: 'Records your decision. Nothing else happens automatically: if the account needs action, take it separately.',
    button: 'Resolve',
  },
  resolve: {
    title: 'Resolve this report',
    help: 'Records your decision. Nothing is removed: use "Remove and resolve" for that.',
    button: 'Resolve',
  },
};

const FeedModeration = (props) => {
  const { record, resource, action } = props;
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(null);
  const addNotice = useNotice();
  const resolving = action.name === 'resolve';
  const text = TEXT[`${resource.id}.${action.name}`] || TEXT[action.name] || TEXT.resolve;

  // `status` is the outcome button pressed (resolve only).
  const submit = async (status) => {
    if (!resolving && !reason.trim()) {
      addNotice({ message: 'Type a reason first.', type: 'error' });
      return;
    }
    setBusy(true);
    try {
      const data = new FormData();
      if (resolving) {
        data.append('status', status);
        data.append('notes', reason.trim());
      } else {
        data.append('reason', reason.trim());
      }
      const response = await new ApiClient().recordAction({
        resourceId: resource.id,
        recordId: record.id,
        actionName: action.name,
        data,
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      const notice = response.data.notice;
      if (notice) addNotice(notice);
      if (notice && notice.type === 'success') setDone(notice.message);
    } catch (err) {
      addNotice({ message: err.message || 'Could not save. Nothing was changed.', type: 'error' });
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <Box p="xl" variant="white">
        <H3>Done</H3>
        <Text>{done}</Text>
      </Box>
    );
  }

  return (
    <Box p="xl" variant="white">
      <H3>{text.title}</H3>
      <Text mb="lg">{text.help}</Text>
      <Label required={!resolving}>{resolving ? 'Notes (optional, kept in the audit log)' : 'Reason (kept in the audit log)'}</Label>
      <TextArea width="100%" rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
      <Box mt="lg">
        {resolving ? OUTCOMES.map((o) => (
          <Button key={o.value} type="button" mr="default" variant="primary" disabled={busy} onClick={() => submit(o.value)}>
            {o.label} ({o.help})
          </Button>
        )) : (
          <Button type="button" variant={text.variant || 'danger'} disabled={busy || !reason.trim()} onClick={() => submit()}>
            {busy ? 'Saving…' : text.button}
          </Button>
        )}
      </Box>
    </Box>
  );
};

export default FeedModeration;
