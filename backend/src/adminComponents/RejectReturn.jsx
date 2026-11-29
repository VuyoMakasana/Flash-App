import React, { useState } from 'react';
import { ApiClient, useNotice } from 'adminjs';
import { Box, H3, Text, TextArea, Label, Button } from '@adminjs/design-system';

// Second review of #109: "Reject" with a typed reason. For a Terms Part B
// return (before collection) the reason is required and the customer is told.
// For a return made before v46, an empty reason is saved as "Rejected via
// admin panel", as before.

const RejectReturn = (props) => {
  const { record, resource, action } = props;
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const addNotice = useNotice();
  const partB = Boolean(record?.params?.return_type);

  const send = async () => {
    if (partB && !reason.trim()) {
      addNotice({ message: 'Type why the return is rejected; the customer is told.', type: 'error' });
      return;
    }
    setBusy(true);
    try {
      const data = new FormData();
      data.append('reason', reason.trim());
      const response = await new ApiClient().recordAction({
        resourceId: resource.id,
        recordId: record.id,
        actionName: action.name,
        data,
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      if (response.data.notice) addNotice(response.data.notice);
      if (response.data.record?.params?.status === 'rejected') setDone(true);
    } catch (err) {
      addNotice({ message: err.message || 'Could not reject the return.', type: 'error' });
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <Box p="xl" variant="white">
        <H3>Rejected</H3>
        <Text>This return is now: rejected.</Text>
      </Box>
    );
  }

  return (
    <Box p="xl" variant="white">
      <H3>Reject this return</H3>
      <Text mb="lg">
        Before collection only. Once a driver has been sent to collect a return made under the Terms, Part B, use "Decide after inspection" instead.
      </Text>
      <Label>Reason (the customer sees it{partB ? '; required' : ''})</Label>
      <TextArea width="100%" rows={4} maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} />
      <Box mt="lg">
        <Button type="button" variant="danger" disabled={busy || (partB && !reason.trim())} onClick={send}>
          {busy ? 'Saving…' : 'Reject'}
        </Button>
      </Box>
    </Box>
  );
};

export default RejectReturn;
