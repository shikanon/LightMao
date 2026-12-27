import assert from 'node:assert/strict';
import test from 'node:test';
import { shellOutputSummary } from '../apps/agent/shell-output.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';

const limit = 1580;
const meta = {
  process_id: 'job-23', status: 'failed', exit_code: 23, signal: null, interactive: false,
  elapsed_ms: 345, reused: false, cursor: 28000, output_start: 11616, has_more: true, truncated: true,
};

test('large terminal receipts keep the process handle, actual result, true tail and independent recovery paths', () => {
  const output = 'first line\n' + '中文🍎"\t\\'.repeat(1500) + '\nlast diagnostic';
  for (const name of ['bash', 'powershell', 'process_read', 'process_write', 'process_stop']) {
    const raw = JSON.stringify({ ...meta, cwd: 'long-path'.repeat(220), output });
    const text = summarizeToolOutput(name, raw, true, limit);
    assert.ok(text.length <= limit);
    const receipt = JSON.parse(text);
    for (const [key, value] of Object.entries(meta)) assert.equal(receipt[key], value);
    const [head, tail] = receipt.output.split('\n[…]\n');
    assert.ok(output.startsWith(head) && head.startsWith('first line'));
    assert.ok(output.endsWith(tail) && tail.endsWith('last diagnostic'));
    assert.doesNotMatch(receipt.output, /[\ud800-\udfff]/u);
    assert.equal(head.length + tail.length + receipt.output_omitted_chars, output.length);
    assert.match(receipt.recovery, /process_read/);
    assert.match(receipt.recovery, /read_tool_result/);
    assert.match(receipt.recovery, /已丢失/);
  }
});

test('projection never confuses archive omission with lost history or a failed command', () => {
  const value = { ...meta, status: 'exited', exit_code: 0, truncated: false, has_more: false,
    output: 'x'.repeat(16000) + 'OK' };
  const summary = JSON.parse(summarizeToolOutput('powershell', JSON.stringify(value), false, limit));
  assert.equal(summary.exit_code, 0);
  assert.equal(summary.truncated, false);
  assert.equal(summary.has_more, false);
  assert.ok(summary.output_omitted_chars > 0);
  assert.match(summary.output, /OK$/);
  assert.doesNotMatch(summary.recovery, /已丢失|process_read/);
  assert.equal(shellOutputSummary('other', value, limit), undefined);
  const short = JSON.stringify({ ...value, output: 'OK' });
  assert.equal(summarizeToolOutput('powershell', short, false, limit), short);
});

test('oversized launch errors preserve status, machine codes and the diagnostic tail', () => {
  const value = { ...meta, exit_code: null, code: 'EACCES', statusCode: 403, input_sent: false,
    error: 'failed ' + 'e'.repeat(4000) + ' permission denied', output: 'a'.repeat(4000) + ' final bytes' };
  const summary = JSON.parse(summarizeToolOutput('process_write', JSON.stringify(value), true, limit));
  assert.equal(summary.code, 'EACCES');
  assert.equal(summary.exit_code, null);
  assert.equal(summary.statusCode, 403);
  assert.equal(summary.input_sent, false);
  assert.match(summary.error, /permission denied$/);
  assert.match(summary.output, /final bytes$/);
});

test('process list projection prioritizes live handles and reports omitted processes', () => {
  const processes = Array.from({ length: 40 }, (_, i) => ({
    process_id: 'id-' + i, status: i >= 32 ? 'running' : 'exited',
    exit_code: i >= 32 ? null : 0, interactive: false, command: 'ignored-preview',
  }));
  const text = summarizeToolOutput('process_list', JSON.stringify({ processes }), false, limit);
  const summary = JSON.parse(text);
  assert.ok(text.length <= limit && summary.omitted_processes > 0);
  assert.equal(summary.omitted_processes + summary.processes.length, 40);
  assert.equal(summary.processes.filter((p: typeof meta) => p.status === 'running').length, 8);
  assert.doesNotMatch(text, /ignored-preview/);
  assert.match(summary.recovery, /read_tool_result/);
});
