'use strict';

const path = require('node:path');
const fs = require('node:fs');

const repo = path.resolve(__dirname, '../..');
const revision = 'working-tree';
function read(relative) {
  const file = 'src/app/' + relative;
  return fs.readFileSync(path.join(repo, file), 'utf8');
}
function dependency(name) {
  return require(path.join(repo, 'node_modules', name));
}
module.exports = { repo, revision, read, dependency };
