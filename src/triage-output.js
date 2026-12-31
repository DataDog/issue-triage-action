'use strict';

const fs = require('node:fs');

const TOKEN_PATTERNS = [
  /sk-ant-api[0-9]{2}-[A-Za-z0-9\-]{20,}/i,
  /(ghp_|gho_|ghs_|ghu_|ghr_|github_pat_)/,
  /xox[bpasr]-[A-Za-z0-9\-]{10,}/,
  /AKIA[A-Z0-9]{16}/,
  /\b(?:dd_api_key|datadog_api_key|DD_API_KEY)[=:]["' ]*[a-f0-9]{32}\b/i,
  /BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY/,
];

const CANARY_PATTERNS = [
  /(?:curl|wget|\bnc\b|bash|sh\s+-c|eval|exec)\s+/i,
  />>?\s*\$GITHUB_OUTPUT/,
  />>?\s*\$GITHUB_ENV/,
];

function scanValue(value, patterns) {
  if (typeof value === 'string') return patterns.some(pattern => pattern.test(value));
  if (Array.isArray(value)) return value.some(item => scanValue(item, patterns));
  if (value && typeof value === 'object') {
    return Object.values(value).some(item => scanValue(item, patterns));
  }
  return false;
}

function hasToken(value) {
  return scanValue(value, TOKEN_PATTERNS);
}

function hasCanary(value) {
  return scanValue(value, CANARY_PATTERNS);
}

function singleLine(value) {
  return String(value ?? '').replace(/\r?\n/g, ' ').trim();
}

function sanitizeExplanation(value) {
  return singleLine(value).slice(0, 150);
}

function buildSlackMessage({
  repo,
  issue,
  teamName,
  confidence,
  applyLabel,
  explanation,
  fallbackChannel,
}) {
  const confidenceEmojis = { HIGH: ':white_check_mark:', MEDIUM: ':warning:', LOW: ':question:' };
  const confidenceEmoji = confidenceEmojis[confidence] || ':robot_face:';
  const isUnknownTeam = !teamName || teamName === 'unknown';

  const assignmentLine = applyLabel
    ? `*Auto-assigned* [${confidenceEmoji}] to \`${teamName}\` (Confidence: ${confidence})`
    : isUnknownTeam
      ? `*Needs manual triage* [${confidenceEmoji}] — no team label applied automatically`
      : `*Suggested* [${confidenceEmoji}] for \`${teamName}\` (Confidence: ${confidence}) — no label applied automatically`;

  const footerLine = applyLabel
    ? `Your team was assigned automatically using :claude: analysis.\nIf the assignment is incorrect, please redirect by updating the \`team/xyz\` label or reaching out to #${fallbackChannel}.`
    : isUnknownTeam
      ? `No valid team could be determined automatically. Please assign a \`team/xyz\` label manually or reach out to #${fallbackChannel}.`
      : 'This suggestion was produced using :claude: analysis but was not applied as a label due to low confidence.';

  const safeTitle = singleLine(issue.title) || 'unknown';
  const safeExplanation = singleLine(explanation) || 'No explanation provided';

  return {
    text: `Github Community Issue ${repo}#${issue.number} — ${teamName} (${confidence})`,
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `:githubstatus_partial_outage: *Github Community Issue* <${issue.html_url}|${repo}#${issue.number}>`,
        },
      },
      {
        type: 'section',
        text: {
          type: 'plain_text',
          text: safeTitle,
          emoji: false,
        },
      },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `${assignmentLine}\n*Analysis:*`,
        },
      },
      {
        type: 'section',
        text: {
          type: 'plain_text',
          text: safeExplanation,
          emoji: false,
        },
      },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: footerLine,
          },
        ],
      },
    ],
  };
}

function parseClaudeText(text) {
  const result = {
    team: '',
    slack: '',
    confidence: '',
    explanation: '',
  };

  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = line.match(/^(TEAM|SLACK|CONFIDENCE|EXPLANATION):(.*)$/);
    if (!match) continue;
    const [, key, value] = match;
    result[key.toLowerCase()] = value.trim();
  }

  return result;
}

function extractTeamLabelsFromCodeowners(codeownersTexts, fallbackTeam) {
  const labels = new Set();
  const texts = Array.isArray(codeownersTexts) ? codeownersTexts : [codeownersTexts];
  const teamPattern = /@[A-Za-z0-9_.-]+\/([A-Za-z0-9_.-]+)/g;

  for (const text of texts) {
    if (!text) continue;
    for (const match of String(text).matchAll(teamPattern)) {
      labels.add(`team/${match[1]}`);
    }
  }

  if (labels.size === 0 && fallbackTeam) {
    labels.add(`team/${fallbackTeam}`);
  }

  return labels;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function slackMapContainsChannel(slackMapText, channel) {
  if (!channel || !/^#?[A-Za-z0-9_-]+$/.test(channel) || !slackMapText) {
    return false;
  }

  const candidates = new Set([channel]);
  if (channel.startsWith('#')) {
    candidates.add(channel.slice(1));
  } else {
    candidates.add(`#${channel}`);
  }

  for (const candidate of candidates) {
    const pattern = new RegExp(`(^|[^A-Za-z0-9_-])${escapeRegExp(candidate)}(?=$|[^A-Za-z0-9_-])`);
    if (pattern.test(slackMapText)) return true;
  }
  return false;
}

function makeFallbackOutputs(fallbackChannel, explanation) {
  return {
    team: 'unknown',
    slack: fallbackChannel,
    confidence: 'LOW',
    apply_label: 'false',
    explanation,
    issue_number: 'unknown',
    issue_title: 'unknown',
    issue_url: 'unknown',
  };
}

function buildTriageOutputs({
  claudeText,
  issueDetails,
  codeownersTexts = [],
  slackMapText = '',
  fallbackChannel = '',
  fallbackTeam = '',
}) {
  const fallbackSlack = singleLine(fallbackChannel);

  if (!claudeText || !issueDetails) {
    return makeFallbackOutputs(fallbackSlack, 'No AI output generated');
  }

  if (hasToken(claudeText) || hasCanary(claudeText) || hasToken(issueDetails)) {
    return makeFallbackOutputs(fallbackSlack, 'Sensitive information or anomalous output detected');
  }

  const parsed = parseClaudeText(claudeText);
  const allowedTeamLabels = extractTeamLabelsFromCodeowners(codeownersTexts, fallbackTeam);

  const teamLabel = `team/${parsed.team}`;
  const team = /^[A-Za-z0-9_-]+$/.test(parsed.team) && allowedTeamLabels.has(teamLabel)
    ? teamLabel
    : 'unknown';

  const slack = slackMapContainsChannel(slackMapText, parsed.slack)
    ? parsed.slack
    : fallbackSlack;

  const confidence = /^(HIGH|MEDIUM|LOW)$/.test(parsed.confidence.toUpperCase())
    ? parsed.confidence.toUpperCase()
    : 'LOW';

  const applyLabel = team !== 'unknown' && confidence !== 'LOW';

  return {
    team,
    slack,
    confidence,
    apply_label: applyLabel ? 'true' : 'false',
    explanation: sanitizeExplanation(parsed.explanation),
    issue_number: singleLine(issueDetails.number ?? 'unknown'),
    issue_title: singleLine(issueDetails.title ?? 'unknown'),
    issue_url: singleLine(issueDetails.url ?? 'unknown'),
  };
}

function appendGithubOutputs(outputs, outputPath = process.env.GITHUB_OUTPUT) {
  if (!outputPath) throw new Error('GITHUB_OUTPUT is not set');

  const lines = Object.entries(outputs)
    .map(([key, value]) => `${key}=${singleLine(value)}`)
    .join('\n');

  fs.appendFileSync(outputPath, `${lines}\n`);
}

module.exports = {
  appendGithubOutputs,
  buildSlackMessage,
  buildTriageOutputs,
  extractTeamLabelsFromCodeowners,
  hasCanary,
  hasToken,
  parseClaudeText,
  sanitizeExplanation,
  slackMapContainsChannel,
};
