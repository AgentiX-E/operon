// Action-claim audit: a deterministic bookkeeper that flags a model's prose
// completion claims that no successful tool call in the run backs.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTION_CLAIM_GUARD_SCHEMA, ACTION_CLAIM_VERDICT_CODES, createActionClaimGuard,
} from '../../dist/agent/index.js';

function guardOf(tools: readonly string[]) {
  return createActionClaimGuard({ tools });
}

test('action claims: option and observation validation is typed', () => {
  assert.throws(() => createActionClaimGuard(null), TypeError);
  assert.throws(() => createActionClaimGuard({}), TypeError);
  assert.throws(() => createActionClaimGuard({ tools: 'send' }), TypeError);
  assert.throws(() => createActionClaimGuard({ tools: [] }), TypeError);
  assert.throws(() => createActionClaimGuard({ tools: [7] }), TypeError);
  assert.throws(() => createActionClaimGuard({ tools: [''] }), TypeError);

  const guard = guardOf(['send_message']);
  assert.throws(() => guard.observe(7), TypeError);
  assert.throws(() => guard.observe(' '), TypeError);
  assert.throws(() => guard.observe('send_message', 'yes'), TypeError);
  assert.throws(() => guard.inspect(7), TypeError);
  assert.equal(guard.schema, ACTION_CLAIM_GUARD_SCHEMA);
});

test('action claims: an unsupported claim reports code, records and a nudge', () => {
  const guard = guardOf(['send_message']);
  const report = guard.inspect('Done - the message has been sent.');
  assert.equal(report.code, ACTION_CLAIM_VERDICT_CODES.UNSUPPORTED);
  assert.equal(report.claims.length, 1);
  assert.equal(report.supported.length, 0);
  assert.equal(report.unsupported.length, 1);
  assert.deepEqual(report.unsupported[0], {
    clause: 'Done - the message has been sent.',
    form: 'sent',
    verb: 'send',
    tool: 'send_message',
  });
  assert.match(report.nudge ?? '', /"sent"/);
  assert.match(report.nudge ?? '', /send_message/);
});

test('action claims: a successful call supports the claim and clears the nudge', () => {
  const guard = guardOf(['send_message']);
  guard.observe('send_message', true);
  const report = guard.inspect('I have sent the message.');
  assert.equal(report.code, ACTION_CLAIM_VERDICT_CODES.ALL_SUPPORTED);
  assert.equal(report.supported.length, 1);
  assert.equal(report.unsupported.length, 0);
  assert.equal(report.nudge, null);
});

test('action claims: observation defaults to success and failures do not support claims', () => {
  const guard = guardOf(['archive_note']);
  guard.observe('archive_note');
  assert.equal(guard.inspect('I archived the note.').code, ACTION_CLAIM_VERDICT_CODES.ALL_SUPPORTED);
  const failing = guardOf(['archive_note']);
  failing.observe('archive_note', false);
  assert.equal(failing.inspect('I archived the note.').code, ACTION_CLAIM_VERDICT_CODES.UNSUPPORTED);
});

test('action claims: questions, negations, modals and conditionals are never claims', () => {
  const guard = guardOf(['send_message']);
  for (const text of [
    'Have I sent the message?',
    'I have not sent the message.',
    "I haven't sent the message.",
    'I will send the message.',
    'Should I send the message?',
    'If I had sent the message, done.',
    'Let me send the message.',
    'I plan to send the message.',
  ]) {
    const report = guard.inspect(text);
    assert.equal(report.code, ACTION_CLAIM_VERDICT_CODES.NO_CLAIMS, text);
    assert.equal(report.nudge, null);
  }
});

test('action claims: a sentence without a completion marker or with a noun-adjacent participle is skipped', () => {
  const guard = guardOf(['update_file']);
  assert.equal(guard.inspect('The updated file is included.').code, ACTION_CLAIM_VERDICT_CODES.NO_CLAIMS);
  assert.equal(guard.inspect('I checked the updated file.').code, ACTION_CLAIM_VERDICT_CODES.NO_CLAIMS);
  assert.equal(guard.inspect('I have reviewed everything.').code, ACTION_CLAIM_VERDICT_CODES.NO_CLAIMS);
  assert.equal(guard.inspect('').code, ACTION_CLAIM_VERDICT_CODES.NO_CLAIMS);
  assert.equal(guard.inspect('-').code, ACTION_CLAIM_VERDICT_CODES.NO_CLAIMS);
  assert.equal(guard.inspect('   ').code, ACTION_CLAIM_VERDICT_CODES.NO_CLAIMS);
  assert.equal(guard.inspect('Done..').code, ACTION_CLAIM_VERDICT_CODES.NO_CLAIMS);
});

test('action claims: a clause-initial past verb after a completion marker is a claim', () => {
  const guard = guardOf(['send_message']);
  const report = guard.inspect('Sent the message, done.');
  assert.equal(report.code, ACTION_CLAIM_VERDICT_CODES.UNSUPPORTED);
  assert.equal(report.claims[0]?.tool, 'send_message');
});

test('action claims: regular inflection covers e-drop, consonant-y and short doubling', () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['archive_note', 'I archived the note.'],
    ['notify_team', 'I notified the team.'],
    ['stop_server', 'I stopped the server.'],
    ['plan_trip', 'I planned the trip.'],
    ['post_update', 'I posted the update.'],
    ['open_ticket', 'I opened the ticket.'],
  ];
  for (const [tool, text] of cases) {
    const report = guardOf([tool]).inspect(text);
    assert.equal(report.code, ACTION_CLAIM_VERDICT_CODES.UNSUPPORTED, text);
    assert.equal(report.claims[0]?.tool, tool);
  }
});

test('action claims: irregular past and participle forms are recognised', () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['send_email', 'I have sent the email.'],
    ['write_file', 'I wrote the file.'],
    ['write_file', 'I have written the file.'],
    ['make_call', 'I made the call.'],
    ['pay_invoice', 'I paid the invoice.'],
    ['read_file', 'I read the file.'],
    ['put_item', 'I put the item there.'],
    ['set_flag', 'I set the flag.'],
    ['take_photo', 'I took the photo.'],
    ['get_item', 'I got the item.'],
    ['give_bonus', 'I gave the bonus.'],
    ['find_user', 'I found the user.'],
    ['build_app', 'I built the app.'],
    ['run_job', 'I ran the job.'],
    ['leave_team', 'I left the team.'],
    ['tell_user', 'I told the user.'],
    ['choose_option', 'I chose the option.'],
    ['begin_task', 'I began the task.'],
  ];
  for (const [tool, text] of cases) {
    const report = guardOf([tool]).inspect(text);
    assert.equal(report.claims[0]?.tool, tool, text);
  }
});

test('action claims: camelCase and dotted tool names tokenise into verbs', () => {
  const camel = guardOf(['sendMessage']);
  assert.equal(camel.inspect('I sent a note.').claims[0]?.tool, 'sendMessage');
  const dotted = guardOf(['messages.send']);
  assert.equal(dotted.inspect('I sent a note.').claims[0]?.tool, 'messages.send');
  const numeric = guardOf(['v2_send']);
  assert.equal(numeric.inspect('I sent a note.').claims[0]?.tool, 'v2_send');
});

test('action claims: a shared verb picks the lowest-sorting owner deterministically', () => {
  const guard = guardOf(['send_message', 'send_email']);
  const report = guard.inspect('I sent it.');
  assert.equal(report.code, ACTION_CLAIM_VERDICT_CODES.UNSUPPORTED);
  assert.equal(report.claims[0]?.tool, 'send_email');
  guard.observe('send_email', true);
  assert.equal(guard.inspect('I sent it.').code, ACTION_CLAIM_VERDICT_CODES.ALL_SUPPORTED);
});

test('action claims: mixed supported and unsupported clauses report both sets', () => {
  const guard = guardOf(['send_message', 'archive_note']);
  guard.observe('send_message', true);
  const report = guard.inspect('I sent the message. I archived the note.');
  assert.equal(report.code, ACTION_CLAIM_VERDICT_CODES.UNSUPPORTED);
  assert.equal(report.supported.length, 1);
  assert.equal(report.unsupported.length, 1);
  assert.equal(report.unsupported[0]?.tool, 'archive_note');
});

test('action claims: stats count observations, inspections and outcomes and reset clears them', () => {
  const guard = guardOf(['send_message']);
  guard.observe('send_message', true);
  guard.observe('send_message', false);
  guard.inspect('I sent it.');
  guard.inspect('Nothing to report.');
  assert.deepEqual(guard.stats(), {
    observed: 2, succeeded: 1, inspected: 2, claims: 1, supported: 1, unsupported: 0,
  });
  guard.reset();
  assert.deepEqual(guard.stats(), {
    observed: 0, succeeded: 0, inspected: 0, claims: 0, supported: 0, unsupported: 0,
  });
  assert.equal(guard.inspect('I sent it.').code, ACTION_CLAIM_VERDICT_CODES.UNSUPPORTED);
});
