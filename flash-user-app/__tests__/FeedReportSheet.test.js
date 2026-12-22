/**
 * The Feed's report sheet (components/FeedReportSheet.js).
 *
 * Found on a real iPhone (2026-12-22): after a report was sent, the "Thanks
 * for telling us" view showed a black bar with no "Done" text, and people
 * were stuck. The Done button used the Send button's style, whose flex: 2 is
 * meant for the button row; in the sheet's column it gave the button a zero
 * flex basis, so it shrank to its padding and the text had no height. jest
 * does no layout, so besides pressing Done this checks the button's own
 * style has no flex. A tap on the dark backdrop also closes the sheet.
 */
import React from 'react';
import { StyleSheet } from 'react-native';
import { render, screen, fireEvent, act } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));

import FeedReportSheet from '../components/FeedReportSheet';

jest.setTimeout(30000);

// As FeedScreen: the sheet is open while there's a target; onClose clears it.
function Host({ onSend, kind = 'comment' }) {
  const [target, setTarget] = React.useState({ kind });
  return <FeedReportSheet target={target} onSend={onSend} onClose={() => setTarget(null)} />;
}

async function sendReport(onSend) {
  render(<Host onSend={onSend} />);
  fireEvent.press(screen.getByTestId('report-reason-spam'));
  await act(async () => { fireEvent.press(screen.getByTestId('report-send')); });
}

describe('the report sheet', () => {
  test('after sending: "Done" renders on its own button, and Done closes the sheet', async () => {
    await sendReport(jest.fn().mockResolvedValue('sent'));
    expect(screen.getByText('Thanks for telling us')).toBeTruthy();
    const done = screen.getByTestId('report-done');
    expect(screen.getByText('Done')).toBeTruthy();
    // The cause of the empty black bar: a flex value on a button in a column.
    const style = StyleSheet.flatten(done.props.style);
    expect(style.flex).toBeUndefined();
    expect(style.flexGrow).toBeUndefined();
    expect(style.flexBasis).toBeUndefined();

    fireEvent.press(done);
    expect(screen.queryByText('Thanks for telling us')).toBeNull();
    expect(screen.queryByTestId('report-done')).toBeNull();
  });

  test('reported before: "Already reported", and Done closes it', async () => {
    await sendReport(jest.fn().mockResolvedValue('already'));
    expect(screen.getByText('Already reported')).toBeTruthy();
    fireEvent.press(screen.getByText('Done'));
    expect(screen.queryByText('Already reported')).toBeNull();
  });

  test('a tap on the dark backdrop closes the thanks', async () => {
    await sendReport(jest.fn().mockResolvedValue('sent'));
    fireEvent.press(screen.getByTestId('report-backdrop'));
    expect(screen.queryByText('Thanks for telling us')).toBeNull();
  });

  test('a tap on the dark backdrop closes the form, like Cancel, without sending', () => {
    const onSend = jest.fn();
    render(<Host onSend={onSend} kind="post" />);
    expect(screen.getByText('Report this post')).toBeTruthy();
    fireEvent.press(screen.getByTestId('report-backdrop'));
    expect(screen.queryByText('Report this post')).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
  });

  test('a failed send keeps the form open to try again', async () => {
    await sendReport(jest.fn().mockResolvedValue(null));
    expect(screen.getByText('Report this comment')).toBeTruthy();
    expect(screen.queryByTestId('report-done')).toBeNull();
  });
});
