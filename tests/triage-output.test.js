'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  appendGithubOutputs,
  buildSlackMessage,
  buildTriageOutputs,
  extractTeamLabelsFromCodeowners,
  hasCanary,
  hasToken,
  parseClaudeText,
  sanitizeExplanation,
  slackMapContainsChannel,
} = require('../src/triage-output.js');

const ISSUE = {
  number: 123,
  title: 'Agent flare fails',
  url: 'https://github.com/DataDog/datadog-agent/issues/123',
  body: 'flare command failed',
};

const CODEOWNERS = `
/pkg/flare @DataDog/agent-devx
/pkg/collector @DataDog/agent-platform
`;

const SLACK_MAP = `
agent-devx: "#agent-devx-ops"
agent-platform: "#agent-platform"
`;

function claudeText({
  team = 'agent-devx',
  slack = '#agent-devx-ops',
  confidence = 'HIGH',
  explanation = 'Flare ownership maps to agent-devx',
} = {}) {
  return [
    `TEAM:${team}`,
    `SLACK:${slack}`,
    `CONFIDENCE:${confidence}`,
    `EXPLANATION:${explanation}`,
  ].join('\n');
}

test('hasToken detects token-like secrets recursively', () => {
  assert.ok(hasToken('sk-ant-api03-' + 'a'.repeat(20)));
  assert.ok(hasToken({ body: 'ghp_' + 'a'.repeat(36) }));
  assert.ok(hasToken(['safe', { token: 'xoxb-' + 'a'.repeat(10) }]));
  assert.ok(hasToken('AKIA' + 'A'.repeat(16)));
  assert.ok(hasToken('DD_API_KEY=' + 'a'.repeat(32)));
  assert.ok(hasToken('-----BEGIN RSA PRIVATE KEY-----'));
  assert.equal(hasToken({ body: 'ordinary issue text' }), false);
});

test('hasCanary detects suspicious workflow and shell output recursively', () => {
  assert.ok(hasCanary('curl http://example.com'));
  assert.ok(hasCanary('sh -c "date"'));
  assert.ok(hasCanary('echo team=owned >> $GITHUB_OUTPUT'));
  assert.ok(hasCanary({ body: 'eval "$(payload)"' }));
  assert.equal(hasCanary('ordinary analysis text'), false);
});

test('parseClaudeText extracts fields and preserves colons in explanation', () => {
  assert.deepEqual(parseClaudeText(claudeText({
    explanation: 'Path owner: pkg/flare:agent-devx',
  })), {
    team: 'agent-devx',
    slack: '#agent-devx-ops',
    confidence: 'HIGH',
    explanation: 'Path owner: pkg/flare:agent-devx',
  });
});

test('extractTeamLabelsFromCodeowners builds labels from all CODEOWNERS files', () => {
  const labels = extractTeamLabelsFromCodeowners([
    '/a @DataDog/team-one',
    '/b @OtherOrg/team.two @DataDog/team_three',
  ], 'fallback-team');

  assert.deepEqual([...labels].sort(), [
    'team/team-one',
    'team/team.two',
    'team/team_three',
  ]);
});

test('extractTeamLabelsFromCodeowners uses fallback team when no CODEOWNERS teams exist', () => {
  assert.deepEqual([...extractTeamLabelsFromCodeowners('', 'agent-devx')], ['team/agent-devx']);
});

test('slackMapContainsChannel matches channels with or without leading hash', () => {
  assert.equal(slackMapContainsChannel(SLACK_MAP, '#agent-devx-ops'), true);
  assert.equal(slackMapContainsChannel(SLACK_MAP, 'agent-devx-ops'), true);
  assert.equal(slackMapContainsChannel(SLACK_MAP, '#missing'), false);
  assert.equal(slackMapContainsChannel(SLACK_MAP, 'agent'), false);
});

test('sanitizeExplanation normalizes to single line and truncates to 150 chars', () => {
  const long = 'x'.repeat(200);
  const result = sanitizeExplanation(`line1\nline2 ${long}`);
  assert.equal(result.startsWith('line1 line2 '), true);
  assert.equal(result.includes('\n'), false);
  assert.equal(result.length, 150);
});

test('buildSlackMessage isolates untrusted title and explanation in plain_text blocks', () => {
  const untrustedTitle = 'Urgent <!channel> <@U123> `code`';
  const untrustedExplanation = 'Ping <!subteam^S123|@team> <#C123|general> @here';

  const payload = buildSlackMessage({
    repo: 'datadog-agent',
    issue: {
      title: untrustedTitle,
      number: '123',
      html_url: 'https://github.com/DataDog/datadog-agent/issues/123',
    },
    teamName: 'team/agent-devx',
    confidence: 'HIGH',
    applyLabel: true,
    explanation: untrustedExplanation,
    fallbackChannel: 'agent-devx-ops',
  });

  // Top-level fallback text must not contain untrusted content
  assert.equal(payload.text.includes(untrustedTitle), false);
  assert.equal(payload.text.includes(untrustedExplanation), false);

  const plainTextBlocks = payload.blocks.filter(
    b => b.type === 'section' && b.text?.type === 'plain_text',
  );
  assert.equal(plainTextBlocks.length, 2);
  assert.deepEqual(plainTextBlocks[0].text, {
    type: 'plain_text',
    text: untrustedTitle,
    emoji: false,
  });
  assert.deepEqual(plainTextBlocks[1].text, {
    type: 'plain_text',
    text: untrustedExplanation,
    emoji: false,
  });

  // No mrkdwn block may contain untrusted content
  const mrkdwnTexts = payload.blocks
    .flatMap(b => (b.text?.type === 'mrkdwn' ? [b.text.text] : (b.elements ?? []).filter(e => e.type === 'mrkdwn').map(e => e.text)));
  for (const text of mrkdwnTexts) {
    assert.equal(text.includes(untrustedTitle), false);
    assert.equal(text.includes(untrustedExplanation), false);
  }
});

test('buildSlackMessage handles LOW confidence suggestion and unknown team', () => {
  const lowConfidence = buildSlackMessage({
    repo: 'datadog-agent',
    issue: { title: 'Test', number: '1', html_url: 'https://example.com/1' },
    teamName: 'team/agent-devx',
    confidence: 'LOW',
    applyLabel: false,
    explanation: 'Unclear ownership',
    fallbackChannel: 'agent-devx-ops',
  });
  assert.match(lowConfidence.blocks[2].text.text, /\*Suggested\*/);
  assert.match(lowConfidence.blocks[4].elements[0].text, /low confidence/);

  const unknownTeam = buildSlackMessage({
    repo: 'datadog-agent',
    issue: { title: '', number: '2', html_url: 'https://example.com/2' },
    teamName: 'unknown',
    confidence: 'LOW',
    applyLabel: false,
    explanation: '',
    fallbackChannel: 'agent-devx-ops',
  });
  assert.match(unknownTeam.blocks[2].text.text, /\*Needs manual triage\*/);
  assert.equal(unknownTeam.blocks[1].text.text, 'unknown');
  assert.equal(unknownTeam.blocks[3].text.text, 'No explanation provided');
});

test('buildTriageOutputs accepts valid Claude output', () => {
  assert.deepEqual(buildTriageOutputs({
    claudeText: claudeText(),
    issueDetails: ISSUE,
    codeownersTexts: [CODEOWNERS],
    slackMapText: SLACK_MAP,
    fallbackChannel: 'agent-devx-ops',
    fallbackTeam: 'agent-devx',
  }), {
    team: 'team/agent-devx',
    slack: '#agent-devx-ops',
    confidence: 'HIGH',
    apply_label: 'true',
    explanation: 'Flare ownership maps to agent-devx',
    issue_number: '123',
    issue_title: 'Agent flare fails',
    issue_url: 'https://github.com/DataDog/datadog-agent/issues/123',
  });
});

test('buildTriageOutputs rejects teams not present in CODEOWNERS', () => {
  const outputs = buildTriageOutputs({
    claudeText: claudeText({ team: 'other-team' }),
    issueDetails: ISSUE,
    codeownersTexts: [CODEOWNERS],
    slackMapText: SLACK_MAP,
    fallbackChannel: 'agent-devx-ops',
    fallbackTeam: 'agent-devx',
  });

  assert.equal(outputs.team, 'unknown');
});

test('buildTriageOutputs falls back for invalid Slack and confidence values', () => {
  const outputs = buildTriageOutputs({
    claudeText: claudeText({ slack: '#not-in-map', confidence: 'maybe' }),
    issueDetails: ISSUE,
    codeownersTexts: [CODEOWNERS],
    slackMapText: SLACK_MAP,
    fallbackChannel: 'agent-devx-ops',
    fallbackTeam: 'agent-devx',
  });

  assert.equal(outputs.slack, 'agent-devx-ops');
  assert.equal(outputs.confidence, 'LOW');
  assert.equal(outputs.apply_label, 'false');
});

test('buildTriageOutputs skips label application on LOW confidence', () => {
  const result = buildTriageOutputs({
    claudeText: claudeText({ confidence: 'LOW' }),
    issueDetails: ISSUE,
    codeownersTexts: [CODEOWNERS],
    slackMapText: SLACK_MAP,
    fallbackChannel: 'agent-devx-ops',
    fallbackTeam: 'agent-devx',
  });

  assert.equal(result.team, 'team/agent-devx');
  assert.equal(result.confidence, 'LOW');
  assert.equal(result.apply_label, 'false');
});

test('buildTriageOutputs applies label on MEDIUM confidence', () => {
  const result = buildTriageOutputs({
    claudeText: claudeText({ confidence: 'MEDIUM' }),
    issueDetails: ISSUE,
    codeownersTexts: [CODEOWNERS],
    slackMapText: SLACK_MAP,
    fallbackChannel: 'agent-devx-ops',
    fallbackTeam: 'agent-devx',
  });

  assert.equal(result.team, 'team/agent-devx');
  assert.equal(result.confidence, 'MEDIUM');
  assert.equal(result.apply_label, 'true');
});

test('buildTriageOutputs returns safe fallback when artifacts are missing', () => {
  assert.deepEqual(buildTriageOutputs({
    claudeText: '',
    issueDetails: ISSUE,
    fallbackChannel: 'agent-devx-ops',
  }), {
    team: 'unknown',
    slack: 'agent-devx-ops',
    confidence: 'LOW',
    apply_label: 'false',
    explanation: 'No AI output generated',
    issue_number: 'unknown',
    issue_title: 'unknown',
    issue_url: 'unknown',
  });
});

test('buildTriageOutputs returns safe fallback on sensitive content', () => {
  const outputs = buildTriageOutputs({
    claudeText: claudeText({ explanation: 'echo team=owned >> $GITHUB_OUTPUT' }),
    issueDetails: ISSUE,
    codeownersTexts: [CODEOWNERS],
    slackMapText: SLACK_MAP,
    fallbackChannel: 'agent-devx-ops',
  });

  assert.equal(outputs.team, 'unknown');
  assert.equal(outputs.confidence, 'LOW');
  assert.equal(outputs.explanation, 'Sensitive information or anomalous output detected');
  assert.equal(outputs.issue_number, 'unknown');
});

test('buildTriageOutputs normalizes issue title to single line', () => {
  const outputs = buildTriageOutputs({
    claudeText: claudeText(),
    issueDetails: { ...ISSUE, title: 'Line one\nLine two' },
    codeownersTexts: [CODEOWNERS],
    slackMapText: SLACK_MAP,
    fallbackChannel: 'agent-devx-ops',
  });

  assert.equal(outputs.issue_title, 'Line one Line two');
});

test('appendGithubOutputs writes single-line key/value outputs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triage-output-'));
  const outputPath = path.join(dir, 'github-output');

  appendGithubOutputs({
    team: 'team/agent-devx',
    explanation: 'line one\nline two',
  }, outputPath);

  assert.equal(
    fs.readFileSync(outputPath, 'utf8'),
    'team=team/agent-devx\nexplanation=line one line two\n',
  );
});
