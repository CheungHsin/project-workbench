import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEnvFile, serializeEnvFile } from '../src/utils/env-file.js';

/** 创建独立的表格行副本，模拟界面逐行编辑，不接触任何实际环境文件。 */
function rows(model) {
  return model.entries.map((entry) => ({ ...entry }));
}

test('env 模型解析单行变量，默认保持注释、空行、export、BOM 和 CRLF', () => {
  const source = '\uFEFF# 示例配置\r\n\r\n  export TOKEN = "demo value"  # 凭据\r\nPORT=3000\r\n';
  const model = parseEnvFile(source);
  assert.equal(model.rawOnly, false);
  assert.deepEqual(model.issues, []);
  assert.equal(model.entries.length, 2);
  assert.equal(model.entries[0].key, 'TOKEN');
  assert.equal(model.entries[0].value, 'demo value');
  assert.equal(model.entries[0].quote, 'double');
  assert.equal(model.entries[0].exported, true);
  assert.equal(serializeEnvFile(model), source);
});

test('修改一项时只重写该行的值，其余字节和行末注释均保持', () => {
  const source =
    '#keep\r\n  export API_URL  =  "http://localhost:3000" \t# service\r\nOTHER=unchanged\n';
  const model = parseEnvFile(source);
  const edited = rows(model);
  edited[0].value = 'http://localhost:4000';
  assert.equal(serializeEnvFile(model, edited), source.replace('localhost:3000', 'localhost:4000'));
});

test('改名保持原始引号、export、缩进与等号空白', () => {
  const source = "\t export OLD\t=  'literal # value'\t# explanation\n";
  const model = parseEnvFile(source);
  const edited = rows(model);
  edited[0].key = 'NEW_KEY';
  assert.equal(serializeEnvFile(model, edited), source.replace('OLD', 'NEW_KEY'));
});

test('删除变量仅删除赋值行，保留相邻注释和空白', () => {
  const source = '# keep first\nA=one\n\n# keep second\nB=two';
  const model = parseEnvFile(source);
  assert.equal(serializeEnvFile(model, [model.entries[1]]), '# keep first\n\n# keep second\nB=two');
});

test('新增变量使用原有 CRLF 与结尾换行格式', () => {
  const source = '\uFEFF# config\r\nA=1\r\n';
  const model = parseEnvFile(source);
  assert.equal(
    serializeEnvFile(model, [...rows(model), { id: 'new-1', key: 'B', value: 'two # words' }]),
    "\uFEFF# config\r\nA=1\r\nB='two # words'\r\n",
  );
});

test('无结尾换行时追加变量仅插入必要分隔，不补额外结尾换行', () => {
  const model = parseEnvFile('A=1');
  assert.equal(
    serializeEnvFile(model, [...rows(model), { id: 'new-1', key: 'B', value: '2' }]),
    'A=1\nB=2',
  );
});

test('空文件与只有 BOM 的文件均可新增变量且不丢 BOM', () => {
  for (const prefix of ['', '\uFEFF']) {
    const model = parseEnvFile(prefix);
    assert.equal(serializeEnvFile(model), prefix);
    assert.equal(serializeEnvFile(model, [{ key: 'FIRST', value: '' }]), `${prefix}FIRST=`);
  }
});

test('混合换行与空白行保持逐字一致', () => {
  const source = 'A=1\r\n \t\n# comment\rB=two\r\n';
  assert.equal(serializeEnvFile(parseEnvFile(source)), source);
});

test('包含井号的引号值不被当作行末注释，裸值注释正确拆分', () => {
  const model = parseEnvFile('A="one#two" # comment\nB=plain#comment\nC=\'x # y\'\n');
  assert.equal(model.rawOnly, false);
  assert.deepEqual(
    model.entries.map((entry) => entry.value),
    ['one#two', 'plain', 'x # y'],
  );
});

test('单双引号的简单值按原引号策略编码，裸值不自动切换引号', () => {
  const model = parseEnvFile('A="old"\nB=\'old\'\nC=old\n');
  const edited = rows(model);
  edited[0].value = 'one # two';
  edited[1].value = 'a "quote" and C:\\data';
  edited[2].value = 'simple words';
  assert.equal(
    serializeEnvFile(model, edited),
    'A="one # two"\nB=\'a "quote" and C:\\data\'\nC=simple words\n',
  );
  edited[2].value = 'needs # quote';
  assert.throws(() => serializeEnvFile(model, edited), /原有引号规则.*原文编辑/);
});

test('表格编辑不转换单引号里的字面反斜杠', () => {
  const source = String.raw`A='literal\nvalue'`;
  const model = parseEnvFile(source);
  assert.equal(model.rawOnly, false);
  assert.equal(model.entries[0].value, String.raw`literal\nvalue`);
  assert.equal(serializeEnvFile(model), source);
  const edited = rows(model);
  edited[0].value = String.raw`next\nvalue`;
  assert.equal(serializeEnvFile(model, edited), String.raw`A='next\nvalue'`);
});

for (const source of [
  'A="line\\nvalue"\n',
  'A="C:\\data"\n',
  'A=${OTHER}/api\n',
  "A='${OTHER}'\n",
  'A=$(echo hidden)\n',
  'A=`command`\n',
  'A="first\nsecond"\n',
  'A=value\\\nnext\n',
  'A="one" + "two"\n',
  'this is not assignment\n',
  'INVALID-KEY=one\n',
  '1KEY=one\n',
]) {
  test(`复杂或不支持的语法只允许原文编辑并完整保留（${JSON.stringify(source).slice(0, 24)}）`, () => {
    const model = parseEnvFile(source);
    assert.equal(model.rawOnly, true);
    assert.ok(model.issues.length > 0);
    assert.equal(serializeEnvFile(model), source);
    assert.throws(
      () => serializeEnvFile(model, [{ id: 'new-1', key: 'ADDED', value: 'safe' }]),
      /原文编辑/,
    );
  });
}

test('重复变量明确提示，不静默折叠或删除原始行', () => {
  const source = 'KEY=first\nexport KEY=second\n';
  const model = parseEnvFile(source);
  assert.equal(model.rawOnly, true);
  assert.equal(model.entries.length, 2);
  assert.ok(model.issues.some((issue) => /KEY.*重复/.test(issue)));
  assert.equal(serializeEnvFile(model), source);
});

test('编辑时校验变量名、重复变量、NUL 与换行，错误不包含变量值', () => {
  const model = parseEnvFile('A=old\n');
  for (const key of ['', 'BAD-KEY', '1KEY', 'SPACE KEY', 'A\0']) {
    assert.throws(
      () => serializeEnvFile(model, [{ id: 'new-1', key, value: 'secret' }]),
      /变量名无效/,
    );
  }
  assert.throws(
    () =>
      serializeEnvFile(model, [
        { id: 'new-1', key: 'DUP', value: 'one' },
        { id: 'new-2', key: 'DUP', value: 'two' },
      ]),
    /DUP.*重复/,
  );
  for (const value of ['secret\0hidden', 'secret\nnext', 'secret\rnext']) {
    assert.throws(
      () => serializeEnvFile(model, [{ id: 'new-1', key: 'NEW', value }]),
      (error) => /NUL 或换行/.test(error.message) && !error.message.includes('secret'),
    );
  }
});

test('包含展开或需要改换引号的编辑明确拒绝，避免改变变量展开语义', () => {
  const model = parseEnvFile('A=bare\nB="double"\nC=\'single\'\n');
  for (const value of ['${OTHER}', '$OTHER', '`command`']) {
    const edited = rows(model);
    edited[0].value = value;
    assert.throws(() => serializeEnvFile(model, edited), /变量展开或命令表达式/);
  }
  const quoted = rows(model);
  quoted[1].value = 'escaped " quote';
  assert.throws(() => serializeEnvFile(model, quoted), /双引号或转义字符/);
  quoted[1].value = 'double';
  quoted[2].value = "single ' quote";
  assert.throws(() => serializeEnvFile(model, quoted), /单引号/);
});

test('新增值含单引号时选用无转义的双引号，无法安全编码则拒绝', () => {
  const model = parseEnvFile('');
  assert.equal(serializeEnvFile(model, [{ key: 'NAME', value: "it's okay" }]), 'NAME="it\'s okay"');
  assert.throws(
    () => serializeEnvFile(model, [{ key: 'NAME', value: 'both \' and " quotes' }]),
    /复杂引号或转义/,
  );
});

test('重复行标识、无效模型及非文本值不被静默接受', () => {
  const model = parseEnvFile('A=one\n');
  assert.throws(
    () =>
      serializeEnvFile(model, [
        { id: 'same', key: 'A', value: 'one' },
        { id: 'same', key: 'B', value: 'two' },
      ]),
    /行标识重复/,
  );
  assert.throws(() => serializeEnvFile({}, []), /编辑模型无效/);
  assert.throws(() => serializeEnvFile(model, [{ key: 'A', value: 1 }]), /值必须是文本/);
  assert.throws(() => parseEnvFile(null), /内容必须是文本/);
});

test('界面误改 entries 原对象也根据独立原文快照识别改动', () => {
  const model = parseEnvFile('A=old # comment\n');
  model.entries[0].value = 'new';
  assert.equal(serializeEnvFile(model), 'A=new # comment\n');
});

test('错误描述不输出不支持语法中的敏感原始值', () => {
  const model = parseEnvFile('TOKEN=${SENSITIVE_SECRET}\n');
  assert.equal(model.rawOnly, true);
  assert.equal(model.issues.join('').includes('SENSITIVE_SECRET'), false);
});
