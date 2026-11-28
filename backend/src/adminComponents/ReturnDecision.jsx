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
    } catch (err) {
      addNotice({ message: err.message || 'Could not save the decision.', type: 'error' });
    } finally {
      setBusy(false);
    }
  };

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
