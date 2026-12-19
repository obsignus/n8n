'use strict';

// What the npm package, the node and the README must agree on, and what Obsignus says
// of itself in every text a user reads.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { Obsignus } = require('../dist/nodes/Obsignus/Obsignus.node.js');
const { ObsignusApi } = require('../dist/credentials/ObsignusApi.credentials.js');
const pkg = require('../package.json');
const codex = require('../dist/nodes/Obsignus/Obsignus.node.json');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('the package is a community node that n8n can verify', () => {
	assert.match(pkg.name, /^(@[a-z0-9-]+\/)?n8n-nodes-[a-z0-9-]+$/);
	assert.ok(pkg.keywords.includes('n8n-community-node-package'));
	assert.equal(pkg.n8n.strict, true);
	assert.deepEqual(pkg.n8n.nodes, ['dist/nodes/Obsignus/Obsignus.node.js']);
	assert.deepEqual(pkg.n8n.credentials, ['dist/credentials/ObsignusApi.credentials.js']);
	// n8n refuses a package with runtime dependencies, or with overrides.
	assert.equal(pkg.dependencies, undefined);
	assert.equal(pkg.overrides, undefined);
	assert.deepEqual(pkg.files, ['dist', '!dist/**/*.tsbuildinfo']);
	if (pkg.name.startsWith('@')) assert.equal(pkg.publishConfig.access, 'public');
});

test('the changelog has a section for this version, and the README installs this package', () => {
	assert.match(read('CHANGELOG.md'), new RegExp(`^## ${pkg.version.replaceAll('.', '\\.')} \\(\\d{4}-\\d{2}-\\d{2}\\)$`, 'm'));
	assert.match(read('README.md'), new RegExp(`^# ${pkg.name}$`, 'm'));
	assert.ok(read('README.md').includes(`enter \`${pkg.name}\``));
});

test('the publish workflow checks the trusted publisher of this package', () => {
	const workflow = read('.github/workflows/publish.yml');
	assert.ok(workflow.includes(`package='${pkg.name.replace('/', '%2f')}'`));
});

test('the texts keep to what Obsignus says of itself', () => {
	const { description } = new Obsignus();
	const credential = new ObsignusApi();
	const texts = [
		pkg.description,
		description.description,
		JSON.stringify(description.properties),
		JSON.stringify(credential.properties),
		JSON.stringify(codex),
		read('README.md'),
		read('CHANGELOG.md'),
	];
	for (const text of texts) {
		// No price, no seal, and the provider is not named.
		assert.doesNotMatch(text, /€|\bEUR\b|\$\s?\d|\bseal|Certigna/i, text.slice(0, 80));
		// English as the site writes it: no straight ellipsis, no em dash.
		assert.doesNotMatch(text, /\.\.\.|—/, text.slice(0, 80));
	}
	const readme = read('README.md');
	assert.match(readme, /qualified trust service provider under the EU eIDAS regulation/);
	assert.match(readme, /the document does not have to leave your servers/);
	assert.match(readme, /It is not a signature/);
});
