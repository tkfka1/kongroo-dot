import { readFileSync } from 'node:fs';
import { defineConfig } from 'eslint/config';
import jsdoc from 'eslint-plugin-jsdoc';
import security from 'eslint-plugin-security';
import tseslint from 'typescript-eslint';

const { files } = JSON.parse(readFileSync(new URL('./tsconfig.server.json', import.meta.url), 'utf8'));
const serverModules = files.filter((file) => file.endsWith('.mjs'));
const domain = serverModules.filter((file) =>
  /(?:approval|oauth-requests|token-crypto|bot-key|bot-removal|file-deletions|identity|wake|presets|friends|messages|groups|boards|(?:dm|group|board)-held)/.test(
    file,
  ),
);
const runtimeField = '/^(platform|version|versions)$/';
const deletionModules = ['server/attachments.mjs', 'server/file-deletions.mjs', 'server/bot-removal.mjs'];
const emptyCatch = { selector: 'CatchClause[body.body.length=0]', message: 'Handle the failure or let it propagate.' };
const directDeletion = {
  selector: [
    'ImportSpecifier[imported.name="DeleteObjectCommand"]',
    'ObjectPattern > Property:matches([key.name="DeleteObjectCommand"], [key.value="DeleteObjectCommand"])',
    'NewExpression:matches([callee.name="DeleteObjectCommand"], [callee.property.name="DeleteObjectCommand"], [callee.property.value="DeleteObjectCommand"])',
  ].join(', '),
  message: 'Delete storage objects through the attachment storage adapter.',
};
const catchHandler =
  'CallExpression:matches([callee.property.name="catch"], [callee.property.value="catch"]) > :matches(ArrowFunctionExpression, FunctionExpression)';
const swallowedFailure = {
  selector: [
    catchHandler + ' > Identifier[name="undefined"]',
    catchHandler + ' > UnaryExpression[operator="void"] > Literal',
    catchHandler + ' > BlockStatement[body.length=0]',
    catchHandler + ' > BlockStatement[body.length=1] > ReturnStatement:not([argument])',
    catchHandler + ' > BlockStatement[body.length=1] > ReturnStatement > Identifier[name="undefined"]',
    catchHandler + ' > BlockStatement[body.length=1] > ReturnStatement > UnaryExpression[operator="void"] > Literal',
  ].join(', '),
  message: 'Surface the failure or record it for retry.',
};
const runtimeModule = '/^(node:)?(os|process)$/';

export default defineConfig([
  { ignores: ['dist/**'] },
  {
    files: serverModules,
    extends: [tseslint.configs.recommendedTypeChecked, security.configs.recommended],
    languageOptions: {
      parserOptions: {
        project: './tsconfig.server.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: { jsdoc },
    rules: {
      '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: false }],
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/ban-ts-comment': ['error', { 'ts-expect-error': true }],
      'jsdoc/reject-any-type': 'error',
      'no-empty': 'error',
      'no-empty-function': 'off',
      '@typescript-eslint/no-empty-function': 'error',
      'no-restricted-syntax': ['error', emptyCatch, directDeletion],
    },
  },
  {
    files: deletionModules.filter((file) => !domain.includes(file)),
    rules: { 'no-restricted-syntax': ['error', emptyCatch, swallowedFailure] },
  },
  ...[false, true].map((guardDeletions) => ({
    files: domain.filter((file) => deletionModules.includes(file) === guardDeletions),
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: ['os', 'node:os', 'process', 'node:process'],
        },
      ],
      'no-restricted-syntax': [
        'error',
        emptyCatch,
        directDeletion,
        ...(guardDeletions ? [swallowedFailure] : []),
        {
          selector: `MemberExpression[object.name="process"]:matches([property.name=${runtimeField}], [property.value=${runtimeField}])`,
          message: 'Keep OS and Node version checks in runtime adapters.',
        },
        {
          selector: `VariableDeclarator[init.name="process"] > ObjectPattern > Property:matches([key.name=${runtimeField}], [key.value=${runtimeField}]), AssignmentExpression[right.name="process"] > ObjectPattern > Property:matches([key.name=${runtimeField}], [key.value=${runtimeField}])`,
          message: 'Keep OS and Node version checks in runtime adapters.',
        },
        {
          selector: `ImportExpression[source.value=${runtimeModule}], ImportExpression > TemplateLiteral[expressions.length=0] > TemplateElement[value.cooked=${runtimeModule}], CallExpression[callee.name="require"] > Literal[value=${runtimeModule}]`,
          message: 'Keep runtime module imports in adapters.',
        },
      ],
    },
  })),
]);
