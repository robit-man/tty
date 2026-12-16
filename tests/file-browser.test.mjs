import assert from 'node:assert/strict';
import {test} from 'node:test';
import {compareFiles, fileBreadcrumbs, fileEntry, fileMatches} from '../shared/tty-file-browser.mjs';

test('breadcrumbs keep the original SFTP bytes for paths with special characters', () => {
  const ref = Buffer.from([47, 104, 111, 109, 101, 47, 255, 47, 110, 101, 119]).toString('base64')
    .replaceAll('+', '-').replaceAll('/', '_');
  const crumbs = fileBreadcrumbs({ref});
  assert.deepEqual(crumbs.map(crumb => crumb.name), ['/', 'home', '�', 'new']);
  assert.equal(crumbs[2].ref, 'L2hvbWUv_w==');
  assert.equal(crumbs.at(-1).ref, ref);
});

test('file search combines filename, metadata and date boundaries', () => {
  const location = {path:'/reports', ref:'L3JlcG9ydHM='};
  const filter = {words:['annual', 'report'], type:'pdf', hidden:false, after:100, before:200};
  const create = (name, modified) => fileEntry(location, {name, modified, kind:'file'});
  assert.equal(fileMatches(create('Report Annual.PDF', 100), filter), true);
  assert.equal(fileMatches(create('Report Annual.PDF', 200), filter), false);
  assert.equal(fileMatches(create('Report Annual.PDF'), filter), false);
  assert.equal(fileMatches(create('Report Annual.txt', 150), filter), false);
  assert.equal(fileMatches(create('.Report Annual.PDF', 150), filter), false);
});

test('sorting by date keeps folders first and missing metadata last', () => {
  const location = {path:'/work', ref:'L3dvcms='};
  const rows = [
    {name:'draft2', kind:'file', modified:100},
    {name:'draft10', kind:'file', modified:100},
    {name:'draft1', kind:'file'},
    {name:'notes', kind:'folder'}
  ].map(item => fileEntry(location, item));
  rows.sort((a, b) => compareFiles(a, b, {sort:'modified', descending:true, foldersFirst:true}));
  assert.deepEqual(rows.map(item => item.name), ['notes', 'draft2', 'draft10', 'draft1']);
});
