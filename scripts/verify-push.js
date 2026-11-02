import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

const ROOT = process.cwd();
const API_DIR = path.join(ROOT, 'api');

const REQUIRED_CLAUDE_MODELS = [
  'claude-haiku-5-5',
  'claude-sonnet-5',
  'claude-haiku-4-5',
  'claude-haiku-4-5-20251001',
];

console.log('=== RogueFA Pre-Push Verification Suite ===\n');

// 1. Check Vercel Hobby Serverless Function Limit (<= 12 non-underscore .js files in api/)
const apiFiles = fs.readdirSync(API_DIR).filter((f) => f.endsWith('.js'));
const publicRoutes = apiFiles.filter((f) => !f.startsWith('_'));
console.log(`[1/5] Checking Vercel serverless function count: ${publicRoutes.length}/12 routes`);
if (publicRoutes.length > 12) {
  console.error(`❌ FAIL: Found ${publicRoutes.length} serverless functions in api/ (Vercel Hobby limit is 12):`, publicRoutes);
  process.exit(1);
}

// 2. Syntax check all api/*.js files
console.log(`[2/5] Running syntax & module import checks across ${apiFiles.length} api/*.js files...`);
for (const file of apiFiles) {
  const fullPath = path.join(API_DIR, file);
  execSync(`node --check "${fullPath}"`, { stdio: 'inherit' });
}

// 3. Verify Claude 5 / 5.5 / 4.5 model IDs are preserved in api/_pipeline.js and api/goldengoose.js
console.log('[3/5] Verifying Claude Haiku 5.5 & Sonnet 5 model identifiers are intact...');
for (const relFile of ['api/_pipeline.js', 'api/goldengoose.js']) {
  const fullPath = path.join(ROOT, relFile);
  const content = fs.readFileSync(fullPath, 'utf8');
  for (const requiredModel of REQUIRED_CLAUDE_MODELS) {
    if (!content.includes(requiredModel)) {
      console.error(`❌ FAIL: Required Anthropic model ID "${requiredModel}" was removed from ${relFile}! Never downgrade or strip Claude 5/5.5 models.`);
      process.exit(1);
    }
  }
}

// 4. Run unit test suite
console.log('[4/5] Running unit tests (npm test)...');
execSync('npm test', { stdio: 'inherit' });

// 5. Run production Vite build
console.log('[5/5] Running production frontend build (npm run build)...');
execSync('npm run build', { stdio: 'inherit' });

console.log('\n✅ All RogueFA pre-push checks passed!\n');
