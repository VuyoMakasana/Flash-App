import React, { useState } from 'react';
import { ApiClient, useNotice } from 'adminjs';
import { Box, H3, Text, Input, TextArea, Label, Button } from '@adminjs/design-system';

// Partner stores Stage 0 PR 8: the two store gate actions that need a typed
// value. An AdminJS record action with no component renders a confirm dialog
// with no form at all, so without this the payload would always be empty and
// both actions would always fail (adminStoreGateActions.js says more).
//
// One component serves both, with everything that differs held in this one
// table rather than spread through the markup.

const FORMS = {
  // Stage 0 PR 9. These two had NO form until then: the actions were
  // `component: false`, so the reason never arrived and the column that exists
  // to hold it was always written NULL.
  rejectStore: {
    field: 'reason',
    title: 'Reject this application',
    help: 'THE APPLICANT IS EMAILED THIS WORDING, EXACTLY AS YOU TYPE IT. Write it for them to read, not as an internal note \u2014 no gate names, no internal detail. The shop stays offline and the applicant keeps their record.',
    label: 'Why is this application being rejected?',
    placeholder: 'e.g. We could not verify the business address you gave us.',
    button: 'Reject and email the applicant',
    busy: 'Rejecting\u2026',
    multiline: true,
  },
  suspendStore: {
    field: 'reason',
    title: 'Suspend this shop',
    help: 'It disappears from the customer app immediately and its staff are signed out of the portal on their very next request. Orders already accepted are left alone and still get delivered. This reason is NOT emailed to anyone \u2014 it is Flash\u2019s own record of why.',
    label: 'Why is this shop being suspended?',
    placeholder: 'e.g. Chargeback dispute opened 28 Dec; trading paused pending the outcome.',
    button: 'Suspend this shop',
    busy: 'Suspending\u2026',
    multiline: true,
  },
  openTestWindow: {
    field: 'customer_email',
    title: 'Open a test window',
    help: "For 60 minutes, ONE customer account can see and order from this shop. Nobody else can — not another signed-in customer, and not a signed-out one. The order is REAL: it takes real money and uses the real split, which is the whole point. Enter the email address of the Flash account that will place it.",
    label: 'Test account email address',
    placeholder: 'the tester\u2019s Flash account email',
    button: 'Open window',
    busy: 'Opening\u2026',
    type: 'email',
  },
  markTestOrderVerified: {
    field: 'order_number',
    title: 'Confirm the test order',
    help: 'Check the money reached the shop\u2019s own bank account FIRST. This is the last gate: the shop goes live to customers. The order is checked before anything is recorded — it must belong to this shop and to the test account, have been placed inside the window, be paid, and its payment must show the split applied with the shop\u2019s share correct.',
    label: 'Order number',
    placeholder: 'e.g. FL-2026-000123',
    button: 'Verify and go live',
    busy: 'Checking\u2026',
    type: 'text',
  },
};

const StoreGateAction = (props) => {
  const { record, resource, action } = props;
  const form = FORMS[action?.name] || FORMS.openTestWindow;
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const addNotice = useNotice();
  const shopName = record?.params?.name || record?.id;

  const submit = async (event) => {
    event.preventDefault();
    if (!value.trim()) {
      addNotice({ message: `Type the ${form.label.toLowerCase()} first.`, type: 'error' });
      return;
    }
    setBusy(true);
    try {
      const data = new FormData();
      data.append(form.field, value.trim());
      const response = await new ApiClient().recordAction({
        resourceId: resource.id,
        recordId: record.id,
        actionName: action.name,
        data,
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      if (response.data.notice) addNotice(response.data.notice);
      if (response.data.notice?.type === 'success') setValue('');
    } catch (err) {
      addNotice({ message: err.message || 'That did not go through.', type: 'error' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Box as="form" onSubmit={submit} p="xl" variant="white">
      <H3>{form.title}</H3>
      <Text mb="lg">{shopName}. {form.help}</Text>
      <Label>{form.label}</Label>
      {form.multiline ? (
        <TextArea
          width="100%"
          rows={4}
          maxLength={1000}
          value={value}
          placeholder={form.placeholder}
          onChange={(e) => setValue(e.target.value)}
        />
      ) : (
        <Input
          width="100%"
          type={form.type}
          value={value}
          placeholder={form.placeholder}
          onChange={(e) => setValue(e.target.value)}
        />
      )}
      <Box mt="lg">
        <Button type="submit" variant="primary" disabled={busy || !value.trim()}>
          {busy ? form.busy : form.button}
        </Button>
      </Box>
    </Box>
  );
};

export default StoreGateAction;
