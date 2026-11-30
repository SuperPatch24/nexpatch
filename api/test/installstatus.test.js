import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reportRows, explainRow, hex } from '../src/lib/installstatus.js';

test('report rows are built from Schema + Values', () => {
  const rows = reportRows({ Schema: [{ Column: 'DeviceName' }, { Column: 'InstallState' }, { Column: 'HexErrorCode' }], Values: [['PC-1', 'failed', '0x800711C7'], ['PC-2', 'installed', '0x0']] });
  assert.deepEqual(rows, [{ DeviceName: 'PC-1', InstallState: 'failed', HexErrorCode: '0x800711C7' }, { DeviceName: 'PC-2', InstallState: 'installed', HexErrorCode: '0x0' }]);
  assert.deepEqual(reportRows({}), []);
});

test('error codes are normalised and explained', () => {
  assert.equal(hex(-2147020345), '0x800711C7');
  assert.equal(hex('0x87d1041c'), '0x87D1041C');
  assert.equal(hex(1), '0x00000001');
  const blocked = explainRow({ DeviceName: 'PC-1', InstallState: 'failed', ErrorCode: -2147020345 });
  assert.equal(blocked.status, 'failed'); assert.equal(blocked.code, '0x800711C7'); assert.match(blocked.advice, /App Control/);
  assert.match(explainRow({ InstallState: 'failed', HexErrorCode: '0x87D1041C' }).advice, /didn’t find the agent afterwards/);
  assert.match(explainRow({ InstallState: 'failed', ErrorCode: 1 }).advice, /exit code 1[\s\S]*logs/);
  assert.match(explainRow({ InstallState: 'failed', HexErrorCode: '0x87D13B9F', InstallStateDetail: 'x' }).advice, /0x87D13B9F \(x\)/);
  const ok = explainRow({ DeviceName: 'PC-2', InstallState: 'installed', HexErrorCode: '0x0' });
  assert.deepEqual([ok.status, ok.code, ok.advice], ['installed', '', '']);
  assert.equal(explainRow({ InstallState: 'notApplicable' }).status, 'notApplicable');
  assert.equal(explainRow({ InstallState: 'pending' }).status, 'pending');
});
