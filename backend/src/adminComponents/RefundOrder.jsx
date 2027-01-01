import React, { useState } from 'react';
import { ApiClient, useNotice } from 'adminjs';
import { Box, H3, Text, TextArea, Input, Label, Button, Radio } from '@adminjs/design-system';

// PR G1 (#106), audit H7: the "Refund" page for a delivered, completed or
// cancelled card order. The reason is required; it's stored with the refund
// and in admin_actions. The server refuses more than what's left, and a second
// refund while one is still being processed.
//
// FI-412: the admin chooses a full or a part refund (nothing is chosen for
// them), and a part refund says how much is goods, delivery and Flash
// goodwill. All three must be filled in, 0 included, because a partner shop
// owes back only its share of the goods. The checks here are for the admin's
// convenience; the server makes every one of them again.

const PARTS = [
  { key: 'goods', label: 'Goods' },
  { key: 'delivery', label: 'Delivery' },
  { key: 'goodwill', label: 'Flash goodwill (Flash pays it; the shop owes nothing)' },
];
const NO_PARTS = { goods: '', delivery: '', goodwill: '' };

const toCents = (text) => (/^\d{1,7}(\.\d{1,2})?$/.test(text.trim()) ? Math.round(Number(text.trim()) * 100) : null);
const rand = (cents) => `R${(cents / 100).toFixed(2)}`;

// "goods R348.00 and delivery R40.00", or nothing when the order's own figures
// don't add up to its total.
const paidFor = (params = {}) => {
  const cents = (value) => Math.round(parseFloat(value || 0) * 100);
  const goods = cents(params.subtotal);
  const delivery = cents(params.delivery_fee) - cents(params.premium_discount_applied);
  return goods + delivery === cents(params.total) ? `: goods ${rand(goods)} and delivery ${rand(delivery)}` : '';
};

const RefundOrder = (props) => {
  const { record, resource, action } = props;
  const [kind, setKind] = useState('');
  const [parts, setParts] = useState(NO_PARTS);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const addNotice = useNotice();
  const orderNumber = record?.params?.order_number || record?.id;
  const total = record?.params?.total;

  const cents = PARTS.map(({ key }) => toCents(parts[key]));
  const totalCents = cents.includes(null) ? null : cents.reduce((sum, c) => sum + c, 0);
  const ready = Boolean(reason.trim()) && (kind === 'full' || (kind === 'part' && totalCents > 0));

  const submit = async (event) => {
    event.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    try {
      const data = new FormData();
      data.append('kind', kind);
      if (kind === 'part') PARTS.forEach(({ key }) => data.append(key, parts[key].trim()));
      data.append('reason', reason.trim());
      const response = await new ApiClient().recordAction({
        resourceId: resource.id,
        recordId: record.id,
        actionName: action.name,
        data,
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      if (response.data.notice) addNotice(response.data.notice);
      if (response.data.notice?.type === 'success') {
        setKind('');
        setParts(NO_PARTS);
        setReason('');
      }
    } catch (err) {
      addNotice({ message: err.message || 'Could not send the refund.', type: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const choice = (value, text) => (
    <Box mb="default">
      <Radio id={`refund-${value}`} name="refund-kind" checked={kind === value} onChange={() => setKind(value)} />
      <Label inline htmlFor={`refund-${value}`} ml="default">{text}</Label>
    </Box>
  );

  let button = 'Choose full or part';
  if (kind === 'full') button = 'Refund in full';
  if (kind === 'part') button = totalCents > 0 ? `Refund ${rand(totalCents)}` : 'Fill in all three parts';

  return (
    <Box as="form" onSubmit={submit} p="xl" variant="white">
      <H3>Refund order {orderNumber}</H3>
      <Text mb="lg">
        {total ? `The customer paid ${rand(Math.round(parseFloat(total) * 100))}${paidFor(record.params)}. ` : ''}
        The money goes back to the customer&apos;s card through Paystack.
      </Text>
      {choice('full', 'Full refund: everything still left of what the customer paid')}
      {choice('part', 'Part refund: say what it is for')}
      {kind === 'part' && (
        <Box mt="lg">
          <Text mb="lg">
            Fill in all three, in rand. Type 0 if none. For a partner shop&apos;s order, the shop owes Flash its share of
            the goods part. It owes nothing for the delivery or goodwill part.
          </Text>
          {PARTS.map(({ key, label }) => (
            <Box key={key} mb="lg">
              <Label required htmlFor={`refund-part-${key}`}>{label}</Label>
              <Input
                id={`refund-part-${key}`}
                width="100%"
                inputMode="decimal"
                placeholder="e.g. 45.00"
                value={parts[key]}
                onChange={(e) => setParts({ ...parts, [key]: e.target.value })}
              />
            </Box>
          ))}
        </Box>
      )}
      <Box mt="lg">
        <Label required>Reason (kept with the refund and in the audit log)</Label>
        <TextArea
          width="100%"
          rows={3}
          maxLength={500}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </Box>
      <Box mt="lg">
        <Button type="submit" variant="danger" disabled={busy || !ready}>
          {busy ? 'Sending…' : button}
        </Button>
      </Box>
    </Box>
  );
};

export default RefundOrder;
