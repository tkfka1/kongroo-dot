module.exports = {
  forbidden: [
    {
      name: 'no-circular-server-imports',
      severity: 'error',
      from: { path: '^server/' },
      to: { circular: true },
    },
    {
      name: 'web-adapters-use-domain-entry-points',
      severity: 'error',
      from: { path: '^server/(?:index|oauth|consent-page)\\.mjs$' },
      to: { path: '^server/(?:bot-key-creation|wake-request|bot-key-locks|file-deletions)\\.mjs$' },
    },
    {
      name: 'web-adapters-use-delivery-entry-points',
      severity: 'error',
      from: { path: '^server/(?:index|oauth|consent-page)\\.mjs$' },
      to: { path: '^server/(?:dm|group|board)-held\\.mjs$' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '^server/(?:.*\\.test\\.mjs$|test-support/)' },
  },
};
