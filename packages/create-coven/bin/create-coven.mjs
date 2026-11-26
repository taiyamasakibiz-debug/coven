#!/usr/bin/env node
// npm run setup（リポを clone した場合）／ npx create-coven（あとで出す形）
import { runWizard } from '../lib/wizard.mjs';

runWizard({ argv: process.argv.slice(2) }).then(
  (code) => process.exit(code),
  (e) => {
    console.error(e?.message ?? e);
    process.exit(1);
  },
);
