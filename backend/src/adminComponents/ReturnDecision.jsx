import React, { useState } from 'react';
import { ApiClient, useNotice } from 'adminjs';
import { Box, H3, Text, TextArea, Label, Button } from '@adminjs/design-system';

// PR G2 (#108): "Decide after inspection" for a return (Terms, Part B). The
// item is back at the store; approve (the customer gets what they asked for:
// a refund through Paystack, or a replacement / repair you arrange) or reject
// (notes required; the customer is told, and the item goes back to them).
// The evidence photos are on the return's page.

const ReturnDecision = (props) => {
  const { record, resource, action } = props;
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const addNotice = useNotice();
  // Review of #109: a decision interrupted before its outcome was saved.
  // The status is kept here and updated from each answer, because AdminJS
  // doesn't refresh the record after this custom call: after a check that
  // finds no refund, the form must offer approve / reject again, never a
  // second "check" that would approve.
  const [status, setStatus] = useState(record?.params?.status);
  const stuck = status === 'refunding';

  const send = async (decision) => {
    if (decision === 'reject' && !notes.trim()) {
      addNotice({ message: 'Type why the return is rejected; the customer is told.', type: 'error' });
      return;
    }
    setBusy(true);
    try {
      const data = new FormData();
      data.append('decision', decision);
      data.append('notes', notes.trim());
      const response = await new ApiClient().recordAction({
        resourceId: resource.id,
        recordId: record.id,
        actionName: action.name,
        data,
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      if (response.data.notice) addNotice(response.data.notice);
      const next = response.data.record?.params?.status;
      if (next) setStatus(next);
    } catch (err) {
      addNotice({ message: err.message || 'Could not save the decision.', type: 'error' });
    } finally {
      setBusy(false);
    }
  };

  if (status && !['approved', 'refunding'].includes(status)) {
    return (
      <Box p="xl" variant="white">
        <H3>Decided</H3>
        <Text>This return is now: {status}.</Text>
      </Box>
    );
  }

  if (stuck) {
    return (
      <Box p="xl" variant="white">
        <H3>Refund being sent</H3>
        <Text mb="lg">
          This return was approved but its outcome wasn't saved. Checking looks up the refund it created: if it went to Paystack, the return is marked refunded; if not, you can decide again. It never sends a second refund.
        </Text>
        <Button type="button" variant="primary" disabled={busy} onClick={() => send('approve')}>
          {busy ? 'Checking…' : 'Check the refund'}
        </Button>
      </Box>
    );
  }

  return (
    <Box p="xl" variant="white">
      <H3>Decide after inspection</H3>
      <Text mb="lg">
        Only once the item is back at the store. Approving gives the customer what they asked for: a refund (sent to Paystack straight away, never more than they paid), or a replacement or repair that you arrange. Rejecting tells the customer why, and the item goes back to them.
      </Text>
      <Label>Inspection notes (required to reject; the customer sees a rejection reason)</Label>
      <TextArea width="100%" rows={4} maxLength={1000} value={notes} onChange={(e) => setNotes(e.target.value)} />
      <Box mt="lg" flex flexDirection="row">
        <Button type="button" variant="primary" mr="default" disabled={busy} onClick={() => send('approve')}>
          {busy ? 'Saving…' : 'Approve'}
        </Button>
        <Button type="button" variant="danger" disabled={busy || !notes.trim()} onClick={() => send('reject')}>
          Reject
        </Button>
      </Box>
    </Box>
  );
};

export default ReturnDecision;
