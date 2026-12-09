// 共同记忆统一入口：API 与 CLI 都从这里取，保证两条路径行为一致。
const store = require("./store");
const render = require("./render");
const sync = require("./sync");
const importer = require("./import");
const heal = require("./heal");
const freeze = require("./freeze");
const archive = require("./archive");

// 注意 sync 模块里也有个同名函数 sync()，别让后面的模块对象把函数覆盖掉：
// 对外 M.sync() 是「执行同步」，模块本体另给 M.syncMod。
module.exports = {
  ...store, ...render, ...sync,
  store, render, syncMod: sync,
  sync: sync.sync,
  importMod: importer,
  importHistory: importer.importAll,
  importState: importer.state,
  heal: heal.heal,
  healState: heal.state,
  freezeMod: freeze,
  freezeStatus: freeze.status,
  setFrozen: freeze.setFrozen,
  archiveMod: archive,
  archiveStatus: archive.status,
  restoreArchived: archive.restore,
};
