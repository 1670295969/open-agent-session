#!/usr/bin/env python3
"""
把 codex 会话的 model_provider「解绑」，让它跟随 ~/.codex/config.toml 的当前默认。

为什么需要：codex resume 会校验会话里钉住的 provider 与配置是否一致，
不一致直接报 `Cannot change this thread's model provider from X to Y`。
所以「关掉网关/换默认 provider」之后，老会话全都打不开。
把 provider 置空后，codex 会回落到配置里的默认 provider —— 这才是
「恢复到当前默认配置」的正确语义。

实测结论（codex-cli 0.172.0）：
  - sqlite `threads.model_provider` 是权威来源，rollout 只是旁证。
    只改 rollout 不改 sqlite → 仍报 Cannot change。
  - 该列是 NOT NULL，只能置空字符串 ''，不能置 NULL。
  - sqlite='' + rollout 删除字段 → resume 走默认 provider（canary 实验证实）。

只改配置字段，绝不碰对话正文/工具输出。

用法:
  codex-untie-provider.py --list                 # 列出所有会话及其 provider 分布
  codex-untie-provider.py --only opensession --dry
  codex-untie-provider.py --only opensession,cctq,codexzh,moapi
  codex-untie-provider.py --all-zombie           # 所有「配置里已不存在」的 provider
  codex-untie-provider.py --ids <id1,id2,...>    # 精确指定会话，不动其他同名 provider
  codex-untie-provider.py --only rsu --fix-rollouts
                                                 # sqlite 已解绑、只补 rollout 字段

建议先加 --dry 看命中范围。执行前会自动备份到
~/.cache/codex-untie-<时间戳>/（state_5.sqlite + config.toml + 相关 rollout）。
"""
import argparse, json, os, shutil, sqlite3
from datetime import datetime

CODEX_HOME = os.environ.get("CODEX_HOME") or os.path.expanduser("~/.codex")
DB = os.path.join(CODEX_HOME, "state_5.sqlite")
CONFIG = os.path.join(CODEX_HOME, "config.toml")


class SkippedZst(Exception):
    """（已废弃）zstd 归档现在会被真正解压改写，不再跳过。保留仅为兼容旧调用。"""


def configured_providers(config_path=CONFIG):
    """从 config.toml 里抓出所有 [model_providers.X] 的 X。"""
    names = set()
    try:
        with open(config_path, encoding="utf-8") as f:
            for line in f:
                s = line.strip()
                if s.startswith("[model_providers.") and s.endswith("]"):
                    names.add(s[len("[model_providers."):-1])
    except FileNotFoundError:
        pass
    return names


def default_provider(config_path=CONFIG):
    try:
        with open(config_path, encoding="utf-8") as f:
            for line in f:
                if line.startswith("model_provider"):
                    return line.split("=", 1)[1].strip().strip('"')
    except FileNotFoundError:
        pass
    return None


def query_threads(providers=None):
    con = sqlite3.connect(DB)
    con.row_factory = sqlite3.Row
    q = "select id, model, model_provider, rollout_path, cwd, created_at from threads"
    args = []
    if providers:
        q += " where model_provider in (%s)" % ",".join("?" * len(providers))
        args = list(providers)
    q += " order by created_at desc"
    rows = [dict(r) for r in con.execute(q, args)]
    con.close()
    return rows


def rollout_of(row):
    """定位 rollout 文件。

    🔴 sqlite 里的 rollout_path 是**绝对路径**，指向创建时的真实目录。
    把 CODEX_HOME 指向副本做测试时，若直接采信这个绝对路径，就会写到
    真实 ~/.codex/sessions 去（已实际踩过：87 个真实文件被误改，
    靠工具备份才恢复）。所以必须先做归属校验：路径不在 CODEX_HOME
    之下就不采信，改用 session id 在 CODEX_HOME/sessions 里找。
    """
    home_real = os.path.realpath(CODEX_HOME)
    p = row.get("rollout_path")
    if p:
        rp = os.path.realpath(p)
        # 只有落在本次 CODEX_HOME 内的绝对路径才可用
        if rp.startswith(home_real + os.sep) and os.path.exists(rp):
            return rp
    # 兜底：按 session id 在 CODEX_HOME/sessions 下找（含 .zst 归档）
    for root, _dirs, files in os.walk(os.path.join(CODEX_HOME, "sessions")):
        for fn in files:
            if row["id"] in fn and (fn.endswith(".jsonl") or fn.endswith(".jsonl.zst")):
                return os.path.join(root, fn)
    return None


def _untie_lines(lines):
    """在已解码的行序列上删 provider 字段，返回 (新行列表, 改动条数)。"""
    changes = 0
    out = []
    for line in lines:
        s = line.rstrip("\n")
        if not s.strip():
            out.append(s); continue
        try:
            d = json.loads(s)
        except Exception:
            out.append(s); continue
        t = d.get("type")
        p = d.get("payload") if isinstance(d.get("payload"), dict) else {}
        hit = False
        if t == "session_meta" and "model_provider" in p:
            p.pop("model_provider"); hit = True
        elif t == "event_msg" and p.get("type") == "thread_settings_applied":
            ts = p.get("thread_settings")
            if isinstance(ts, dict) and "model_provider_id" in ts:
                ts.pop("model_provider_id"); hit = True
        # 老版本还在 turn_context 里记过 provider
        if t == "turn_context":
            for k in ("model_provider", "model_provider_id"):
                if k in p:
                    p.pop(k); hit = True
        if hit:
            changes += 1
            out.append(json.dumps(d, ensure_ascii=False, separators=(",", ":")))
        else:
            out.append(s)
    return out, changes


def untie_rollout(path, dry=False):
    """删掉 rollout 里钉 provider 的字段；返回改动条数。

    🔴 `.jsonl.zst` 是 zstd 压缩的归档会话，**必须处理，不能跳过**。
    只解绑 sqlite 是不够的：sqlite 置空后 codex 会回退去读 rollout 里的
    session_meta.model_provider，那里还钉着旧 provider，于是报
    `This chat uses model provider "X", which is no longer configured`（实测）。
    所以 zst 要解压 → 改 → 重新压缩，整条链路原子替换。
    """
    if path.endswith(".zst"):
        return _untie_zst(path, dry)

    lines = []
    with open(path, encoding="utf-8", errors="replace") as f:
        lines = f.read().splitlines()
    out, changes = _untie_lines(lines)
    if changes and not dry:
        tmp = path + ".untie"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write("\n".join(out) + "\n")
        os.replace(tmp, path)
    return changes


def _untie_zst(path, dry=False):
    """解压 → 改 → 重压。用系统 zstd（本机 v1.4.8，这些归档都是单帧）。"""
    if not shutil.which("zstd"):
        raise RuntimeError("找不到 zstd 命令，无法处理 .jsonl.zst")
    import subprocess
    try:
        raw = subprocess.run(["zstd", "-dc", path], capture_output=True, check=True).stdout
    except subprocess.CalledProcessError as e:
        raise RuntimeError(f"zstd 解压失败: {e.stderr.decode('utf-8', 'replace')[:120]}")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise RuntimeError("解压后不是 UTF-8 文本，拒绝处理")
    lines = text.splitlines()
    out, changes = _untie_lines(lines)
    if not changes or dry:
        return changes
    body = ("\n".join(out) + "\n").encode("utf-8")
    tmp = path + ".untie"
    try:
        with open(tmp, "wb") as f:
            # -19 与原归档同档；-T0 多线程对小文件无意义，保持单线程确定输出
            subprocess.run(["zstd", "-19", "-q", "-o", tmp, "-f"], input=body, check=True)
        # 压缩完自检：能否解回同样的行数
        back = subprocess.run(["zstd", "-dc", tmp], capture_output=True, check=True).stdout
        if back.decode("utf-8").splitlines() != out:
            raise RuntimeError("重压后自检不一致，放弃写入")
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)
    return changes


def _read_rollout_text(path, limit=None):
    """读出 rollout 的文本内容（zst 自动解压）。"""
    if path.endswith(".zst"):
        import subprocess
        raw = subprocess.run(["zstd", "-dc", path], capture_output=True, check=True,
                             timeout=60).stdout
        return raw.decode("utf-8", "replace")
    with open(path, encoding="utf-8", errors="replace") as f:
        return f.read(limit) if limit else f.read()


def _providers_in_rollout(path):
    """看 rollout 里还钉着哪些 provider。只看前几行（session_meta 在首行）。"""
    try:
        txt = _read_rollout_text(path, limit=20000)
    except Exception:
        return []
    found = []
    for line in txt.splitlines()[:5]:
        if not line.strip():
            continue
        try:
            d = json.loads(line)
        except Exception:
            continue
        p = d.get("payload") if isinstance(d.get("payload"), dict) else {}
        v = p.get("model_provider") or (p.get("thread_settings") or {}).get("model_provider_id")
        if v and v not in found:
            found.append(v)
    return found


def _backup(rows, paths=None):
    """备份 sqlite + config + 指定 rollout（或不传则按 rows 推断）。返回目录。"""
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    bk = os.path.join(os.path.expanduser("~/.cache"), f"codex-untie-{stamp}")
    os.makedirs(os.path.join(bk, "rollouts"), exist_ok=True)
    src = sqlite3.connect(DB)
    dst = sqlite3.connect(os.path.join(bk, "state_5.sqlite"))
    with dst:
        src.backup(dst)              # backup() 是连接方法，不是 SQL 语句
    dst.close(); src.close()
    if os.path.exists(CONFIG):
        shutil.copy2(CONFIG, os.path.join(bk, "config.toml"))
    for rp in (paths if paths is not None else [rollout_of(r) for r in rows]):
        if rp and os.path.exists(rp):
            shutil.copy2(rp, os.path.join(bk, "rollouts", os.path.basename(rp)))
    print(f"\n备份: {bk}")
    return bk


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--list", action="store_true", help="只列出会话，不修改")
    ap.add_argument("--only", default="", help="逗号分隔的 provider 名")
    ap.add_argument("--ids", default="", help="逗号分隔的 session id（精确指定，优先于 --only）")
    ap.add_argument("--all-zombie", action="store_true", help="选中所有配置里已不存在的 provider")
    ap.add_argument("--fix-rollouts", action="store_true",
                    help="只补 rollout 字段（sqlite 已解绑但 rollout 还没跟上的情况）")
    ap.add_argument("--stuck", action="store_true",
                    help="扫描并修复「sqlite 已解绑、但 rollout 仍钉着已失效 provider」的会话"
                         "（典型是被跳过没处理的 .jsonl.zst 归档）")
    ap.add_argument("--dry", action="store_true", help="只演练不写盘")
    ap.add_argument("--no-backup", action="store_true", help="跳过备份（不推荐）")
    a = ap.parse_args()

    cfg = configured_providers()
    dfp = default_provider()
    print(f"配置里现有 provider: {sorted(cfg) or '(空)'}")
    print(f"当前默认 provider: {dfp}")

    targets = [x for x in a.only.split(",") if x]
    ids = [x.strip() for x in a.ids.split(",") if x.strip()]
    if ids:
        con = sqlite3.connect(DB)
        con.row_factory = sqlite3.Row
        q = "select id, model, model_provider, rollout_path, cwd, created_at from threads where id in (%s) order by created_at desc" % ",".join("?" * len(ids))
        rows = [dict(r) for r in con.execute(q, ids)]
        con.close()
        targets = ["<按 id>"]
    if a.all_zombie:
        con = sqlite3.connect(DB)
        allp = {r[0] for r in con.execute("select distinct model_provider from threads")}
        con.close()
        targets = sorted(p for p in allp if p and p not in cfg)
        print(f"僵尸 provider（配置里没有）: {targets}")

    # --stuck 是全局扫描：不需要 targets，直接拿全库
    if a.stuck:
        rows = query_threads(None)
    elif not targets and not ids:
        if a.list:
            con = sqlite3.connect(DB)
            print("\nprovider 分布:")
            for prov, n in con.execute(
                "select model_provider, count(*) from threads group by 1 order by 2 desc"):
                if not prov:
                    mark = "  <-- 已解绑，跟随默认"
                elif prov not in cfg:
                    mark = "  <-- 配置里已不存在（僵尸）"
                else:
                    mark = ""
                print(f"  {prov or '(空)':<20} {n:>4}{mark}")
            con.close()
            return
        print("\n没指定目标。用 --list 查看，或 --only <名字> / --all-zombie / --stuck")
        return

    if not ids and not a.stuck:
        rows = query_threads(targets)
    if not a.stuck:
        print(f"\n命中 {len(rows)} 个会话:")
        for r in rows[:10]:
            print(f"  {r['id'][:8]}  {r['model_provider']:<14} {(r['model'] or '(无)')[:28]}")
        if len(rows) > 10:
            print(f"  ... 另 {len(rows)-10} 个")

    # 只补 rollout：sqlite 已解绑，但 rollout 里还留着 provider 字段
    if a.fix_rollouts:
        if a.dry:
            print("\n[dry] 未写入。")
            return
        n, skipped = 0, []
        for r in rows:
            rp = rollout_of(r)
            if not rp:
                skipped.append((r["id"], "找不到 rollout")); continue
            try:
                n += untie_rollout(rp)
            except Exception as e:
                skipped.append((r["id"], f"{type(e).__name__}: {e}"))
        print(f"\nrollout: {n} 条记录去掉 provider 字段")
        if skipped:
            print(f"跳过 {len(skipped)} 个:")
            for sid, why in skipped[:8]:
                print(f"  ! {sid[:8]}  {why}")
        return

    # 扫「sqlite 已空、但 rollout 里还钉着已不存在 provider」的会话。
    # 这类会话 resume 会直接报 modelProviderNotConfigured，必须修。
    if a.stuck:
        stuck = []
        for r in rows:
            if r["model_provider"]:
                continue                      # sqlite 侧还钉着，不归这里管
            rp = rollout_of(r)
            if not rp:
                continue
            found = _providers_in_rollout(rp)
            bad = [x for x in found if x and x not in cfg]
            if bad:
                stuck.append((r, rp, bad))
        print(f"\n🔴 sqlite 已解绑但 rollout 仍卡住的: {len(stuck)} 个")
        for r, rp, bad in stuck[:12]:
            print(f"  {r['id'][:8]}  {bad}  {'zst' if rp.endswith('.zst') else 'jsonl'}")
        if len(stuck) > 12:
            print(f"  ... 另 {len(stuck)-12} 个")
        if not stuck:
            print("  无需处理 ✅")
            return
        if a.dry:
            print("\n[dry] 未写入。")
            return
        _backup([r for r, _rp, _b in stuck], 
                [rp for _r, rp, _b in stuck])
        n, skipped = 0, []
        for r, rp, _bad in stuck:
            try:
                n += untie_rollout(rp)
            except Exception as e:
                skipped.append((r["id"], f"{type(e).__name__}: {e}"))
        print(f"\nrollout: {n} 条记录去掉 provider 字段")
        if skipped:
            print(f"失败 {len(skipped)} 个:")
            for sid, why in skipped:
                print(f"  ! {sid[:8]}  {why}")
        return

    if a.dry:
        print("\n[dry] 未写入。")
        return

    if not a.no_backup:
        _backup(rows)

    # 1) sqlite 置空
    con = sqlite3.connect(DB)
    with con:
        con.execute("begin immediate")
        for r in rows:
            con.execute("update threads set model_provider='' where id=?", (r["id"],))
    con.close()
    print(f"sqlite: {len(rows)} 行 model_provider -> ''")

    # 2) rollout 删字段
    n_roll = 0
    skipped = []
    for r in rows:
        rp = rollout_of(r)
        if not rp:
            skipped.append((r["id"], "rollout 文件找不到"))
            continue
        try:
            c = untie_rollout(rp)
            n_roll += c
        except Exception as e:
            skipped.append((r["id"], f"{type(e).__name__}: {e}"))
    print(f"rollout: {n_roll} 条记录去掉 provider 字段")
    if skipped:
        print(f"跳过 {len(skipped)} 个:")
        for sid, why in skipped[:8]:
            print(f"  ! {sid[:8]}  {why}")
        if len(skipped) > 8:
            print(f"  ... 另 {len(skipped)-8} 个")

    print(f"\n完成。这些会话现在会跟随配置默认值（当前 = {dfp}）。")


if __name__ == "__main__":
    main()
