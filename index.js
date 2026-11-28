import { saveSettings } from '../../../../script.js';

/*
 * 柏宝绘没有开放写入画师串的接口，这里直接改它在 extension_settings 里的数据，
 * 保存后立即刷新页面，让柏宝绘重新载入。刷新前不能拖延：柏宝绘任何一次自身保存
 * 都会用它内存里的旧列表整体覆盖 extension_settings[baibai_image]。
 */

const BBI_KEY = 'baibai_image';
const PREVIEW_FOLDER = '柏宝绘_画师串';
const PREVIEW_MAX_EDGE = 512;
const PREVIEW_QUALITY = 0.85;
const FILE_FORMAT = 'baibai-image-artists';
const FILE_VERSION = 1;
const PENDING_KEY = 'bbiImporter.pending';
const TITLE = '柏宝绘批量导入';

const MODE_LABELS = {
    copy: '同名另存（推荐，自动改名成新的一条，不会动已有的）',
    skip: '同名跳过（保留已有的那条）',
    overwrite: '同名覆盖（用文件内容更新已有的那条）',
};

const ACTION_LABELS = {
    new: '新增',
    overwrite: '覆盖',
    skip: '跳过',
    same: '已存在',
};

const getCtx = () => SillyTavern.getContext();

function getBbiSettings() {
    const root = getCtx().extensionSettings?.[BBI_KEY];
    if (!root || typeof root !== 'object' || !root.nai || typeof root.nai !== 'object') return null;
    return root;
}

function existingArtists() {
    const list = getBbiSettings()?.nai?.artistPresets;
    return Array.isArray(list) ? list : [];
}

const str = v => (typeof v === 'string' ? v.trim() : '');

function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
        if (value === undefined || value === null || value === false) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
        else node.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of [].concat(children)) {
        if (child === null || child === undefined || child === false) continue;
        node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
}

function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

const htmlLines = lines => lines.map(escapeHtml).join('<br>');

function errorText(error) {
    return error instanceof Error ? error.message : String(error);
}

/* ================= 读取文件 ================= */

function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('读取文件失败'));
        reader.readAsDataURL(blob);
    });
}

function loadImage(src) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('不是有效的图片'));
        img.src = src;
    });
}

/** 与柏宝绘自己的预览图一致：最长边 512 的 jpeg。 */
async function makeThumbnail(dataUrl) {
    const img = await loadImage(dataUrl);
    const scale = Math.min(1, PREVIEW_MAX_EDGE / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    const g = canvas.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', PREVIEW_QUALITY);
}

function baseName(path) {
    return path.split(/[\\/]/).pop().toLowerCase();
}

async function resolvePreview(ref, imageFiles) {
    if (/^data:image\//i.test(ref)) return ref;
    if (/^https?:\/\//i.test(ref)) {
        let response;
        try {
            response = await fetch(ref);
        } catch {
            throw new Error('网络图片下载失败（对方网站可能不允许读取），可以改成把图片和 JSON 一起选中');
        }
        if (!response.ok) throw new Error(`网络图片下载失败 (${response.status})`);
        return blobToDataUrl(await response.blob());
    }
    const compact = ref.replace(/\s/g, '');
    if (compact.length > 200 && /^[A-Za-z0-9+/]+=*$/.test(compact)) return `data:image/png;base64,${compact}`;
    const file = imageFiles.get(baseName(ref));
    if (!file) throw new Error(`没找到图片「${ref}」，请把它和 JSON 一起选中`);
    return blobToDataUrl(file);
}

/**
 * 智绘姬预设格式（智能表格「智绘姬 JSON」导出同此格式）：
 * { presets: { 名称: { fixedPrompt, fixedPrompt_end, negativePrompt } }, images: { 名称?: dataURL } }
 * 对应位置与柏宝绘自带的智绘姬迁移一致。
 */
function fromZhihuiji(json) {
    const images = json.images && typeof json.images === 'object' ? json.images : {};
    return Object.entries(json.presets).map(([name, preset]) => {
        const p = preset && typeof preset === 'object' ? preset : {};
        const image = images[name];
        return {
            name,
            prompt: p.fixedPrompt,
            quality: p.fixedPrompt_end,
            negative: p.negativePrompt,
            preview: typeof image === 'string' && /^data:image\//i.test(image) ? image : '',
        };
    });
}

function parseEntries(json, sourceName, problems) {
    const isZhihuiji = !Array.isArray(json) && json?.presets && typeof json.presets === 'object' && !Array.isArray(json.presets);
    const list = isZhihuiji
        ? fromZhihuiji(json)
        : Array.isArray(json) ? json : Array.isArray(json?.artists) ? json.artists : null;
    if (!list) {
        problems.push(`${sourceName}：没有找到画风列表（支持 artists 数组，或智绘姬格式的 presets），整个文件已忽略`);
        return [];
    }
    const entries = [];
    list.forEach((raw, i) => {
        const where = `${sourceName} 第 ${i + 1} 条`;
        if (!raw || typeof raw !== 'object') {
            problems.push(`${where}：格式不对，已忽略`);
            return;
        }
        const name = str(raw.name);
        if (!name) {
            problems.push(`${where}：缺少名字（name），已忽略`);
            return;
        }
        const entry = {
            name,
            prompt: str(raw.prompt),
            quality: str(raw.quality),
            negative: str(raw.negative),
            preview: str(raw.preview),
            thumb: '',
        };
        if (!entry.prompt && !entry.quality && !entry.negative) {
            problems.push(`「${name}」：画师串、质量词、负面词都是空的，已忽略`);
            return;
        }
        entries.push(entry);
    });
    return entries;
}

async function readSelection(files) {
    const jsonFiles = files.filter(f => /\.json$/i.test(f.name) || f.type === 'application/json');
    const imageFiles = new Map(files.filter(f => f.type.startsWith('image/')).map(f => [f.name.toLowerCase(), f]));
    if (!jsonFiles.length) throw new Error('请至少选中一个 .json 文件');

    const problems = [];
    const byName = new Map();
    for (const file of jsonFiles.sort((a, b) => a.name.localeCompare(b.name))) {
        let json;
        try {
            json = JSON.parse((await file.text()).replace(/^﻿/, ''));
        } catch (error) {
            problems.push(`${file.name}：不是有效的 JSON（${errorText(error)}），整个文件已忽略`);
            continue;
        }
        for (const entry of parseEntries(json, file.name, problems)) {
            if (byName.has(entry.name)) problems.push(`「${entry.name}」在文件里出现了多次，只保留最后一条`);
            byName.set(entry.name, entry);
        }
    }

    const entries = [...byName.values()];
    const withPreview = entries.filter(e => e.preview);
    if (withPreview.length) {
        const toast = toastr.info('', '正在读取预览图…', { timeOut: 0, extendedTimeOut: 0, tapToDismiss: false });
        let done = 0;
        const queue = [...withPreview];
        const worker = async () => {
            for (let entry = queue.shift(); entry; entry = queue.shift()) {
                try {
                    entry.thumb = await makeThumbnail(await resolvePreview(entry.preview, imageFiles));
                } catch (error) {
                    problems.push(`「${entry.name}」的预览图：${errorText(error)}（文字部分照常导入）`);
                }
                done += 1;
                toast.find('.toast-message').text(`${done} / ${withPreview.length}`);
            }
        };
        try {
            await Promise.all(Array.from({ length: 4 }, worker));
        } finally {
            toastr.clear(toast);
        }
    }
    return { entries, problems };
}

/* ================= 导入计划 ================= */

function uniqueName(name, taken) {
    for (let n = 2; ; n += 1) {
        const candidate = `${name} (${n})`;
        if (!taken.has(candidate)) return candidate;
    }
}

function buildPlan(entries, mode, useNegative) {
    const existing = existingArtists();
    const taken = new Set(existing.map(a => a.name));
    return entries.map(source => {
        const entry = { ...source, negative: useNegative ? source.negative : '' };
        const match = existing.find(a => str(a.name) === entry.name);
        if (!match) {
            taken.add(entry.name);
            return { entry, action: 'new', name: entry.name };
        }
        const sameText =
            str(match.prompt) === entry.prompt &&
            str(match.quality) === entry.quality &&
            str(match.negative) === entry.negative;
        if (sameText && !entry.thumb) return { entry, action: 'same', target: match, name: match.name };
        if (mode === 'skip') return { entry, action: 'skip', target: match, name: match.name };
        if (mode === 'copy' && !sameText) {
            const name = uniqueName(entry.name, taken);
            taken.add(name);
            return { entry, action: 'new', name };
        }
        return { entry, action: 'overwrite', target: match, name: match.name };
    });
}

function countActions(plan) {
    const counts = { new: 0, overwrite: 0, skip: 0, same: 0 };
    for (const item of plan) counts[item.action] += 1;
    return counts;
}

/* ================= 预览弹窗 ================= */

function renderPreview(container, state) {
    const plan = buildPlan(state.entries, state.mode, state.useNegative);
    state.plan = plan;
    const counts = countActions(plan);
    container.replaceChildren();

    container.append(
        el('div', { class: 'bbii-summary' }, [
            `共 ${plan.length} 条：`,
            el('b', { class: 'bbii-tag bbii-new', text: `新增 ${counts.new}` }),
            el('b', { class: 'bbii-tag bbii-overwrite', text: `覆盖 ${counts.overwrite}` }),
            el('b', { class: 'bbii-tag bbii-skip', text: `跳过 ${counts.skip + counts.same}` }),
        ]),
    );

    if (plan.length) {
        container.append(
            el('table', { class: 'bbii-table' }, [
                el('thead', {}, el('tr', {}, ['状态', '预览', '名称', '画师串'].map(t => el('th', { text: t })))),
                el(
                    'tbody',
                    {},
                    plan.map(item =>
                        el('tr', {}, [
                            el('td', {}, el('span', { class: `bbii-tag bbii-${item.action === 'same' ? 'skip' : item.action}`, text: ACTION_LABELS[item.action] })),
                            el('td', {}, item.entry.thumb ? el('img', { class: 'bbii-thumb', src: item.entry.thumb, alt: '' }) : '—'),
                            el('td', { class: 'bbii-name', text: item.name !== item.entry.name ? `${item.entry.name} → ${item.name}` : item.name }),
                            el('td', { class: 'bbii-prompt', text: item.entry.prompt || '（空）', title: item.entry.prompt }),
                        ]),
                    ),
                ),
            ]),
        );
    }
}

async function showImportDialog(entries, problems) {
    const ctx = getCtx();
    const state = { entries, mode: 'copy', useNegative: true, plan: [] };
    const tableBox = el('div', { class: 'bbii-preview' });
    const hasConflicts = entries.some(e => existingArtists().some(a => str(a.name) === e.name));
    const hasNegative = entries.some(e => e.negative);

    const content = el('div', { class: 'bbii-dialog' }, [
        el('h3', { text: '导入画风到柏宝绘' }),
        hasNegative
            ? el('div', { class: 'bbii-modes' }, [
                  el('label', { class: 'checkbox_label' }, [
                      el('input', {
                          type: 'checkbox',
                          checked: state.useNegative,
                          onchange: event => {
                              state.useNegative = event.target.checked;
                              renderPreview(tableBox, state);
                          },
                      }),
                      '导入文件里的负面词',
                  ]),
                  el('small', {
                      class: 'bbii-hint',
                      text: '勾选：用文件里的负面词，完全替换官方推荐的负面词。不勾选：使用柏宝绘为当前模型推荐的官方负面词。图片自带的负面词常混有只适合那张图的词，出图跑偏时可以取消勾选重新导入。',
                  }),
              ])
            : null,
        hasConflicts
            ? el('div', { class: 'bbii-modes' }, [
                  el('div', { text: '有些名字柏宝绘里已经有了，怎么处理？（不确定就保持默认）' }),
                  ...Object.entries(MODE_LABELS).map(([value, label]) =>
                      el('label', { class: 'checkbox_label' }, [
                          el('input', {
                              type: 'radio',
                              name: 'bbii-mode',
                              value,
                              checked: value === state.mode,
                              onchange: () => {
                                  state.mode = value;
                                  renderPreview(tableBox, state);
                              },
                          }),
                          label,
                      ]),
                  ),
              ])
            : null,
        problems.length
            ? el('details', { class: 'bbii-problems', open: true }, [
                  el('summary', { text: `有 ${problems.length} 个提示` }),
                  el('ul', {}, problems.map(p => el('li', { text: p }))),
              ])
            : null,
        tableBox,
        el('div', { class: 'bbii-hint', text: '确认后会自动刷新页面，导入的画风在柏宝绘 → NovelAI → 画师串库里。' }),
    ]);
    renderPreview(tableBox, state);

    const popup = new ctx.Popup(content, ctx.POPUP_TYPE.CONFIRM, '', {
        okButton: '开始导入',
        cancelButton: '取消',
        wide: true,
        large: true,
        allowVerticalScrolling: true,
        leftAlign: true,
    });
    const result = await popup.show();
    return result === (ctx.POPUP_RESULT?.AFFIRMATIVE ?? 1) ? state.plan : null;
}

/* ================= 写入 ================= */

async function uploadPreview(id, jpegDataUrl) {
    const response = await fetch('/api/images/upload', {
        method: 'POST',
        headers: getCtx().getRequestHeaders(),
        body: JSON.stringify({
            image: jpegDataUrl.split(',')[1] ?? '',
            format: 'jpg',
            ch_name: PREVIEW_FOLDER,
            filename: id,
        }),
    });
    const text = await response.text().catch(() => '');
    if (!response.ok) throw new Error(`上传失败 (${response.status})`);
    const path = JSON.parse(text)?.path;
    if (typeof path !== 'string' || !path) throw new Error('上传失败：服务器没有返回路径');
    return path;
}

async function applyPlan(plan) {
    const writes = plan.filter(item => item.action === 'new' || item.action === 'overwrite');
    const counts = countActions(plan);
    if (!writes.length) {
        toastr.info('没有需要导入的内容（全部已存在或被跳过）', TITLE);
        return;
    }
    if (!getBbiSettings()) throw new Error('没有检测到柏宝绘的设置，请先安装柏宝绘并刷新一次页面');

    const stamp = Date.now();
    writes.forEach((item, i) => {
        item.id = item.action === 'overwrite' ? item.target.id : `art_${stamp}_i${i + 1}`;
    });

    const warnings = [];
    const uploads = writes.filter(item => item.entry.thumb);
    if (uploads.length) {
        const toast = toastr.info('', '正在上传预览图…', { timeOut: 0, extendedTimeOut: 0, tapToDismiss: false });
        try {
            for (const [i, item] of uploads.entries()) {
                toast.find('.toast-message').text(`${i + 1} / ${uploads.length}`);
                try {
                    item.previewPath = await uploadPreview(item.id, item.entry.thumb);
                } catch (error) {
                    warnings.push(`「${item.name}」预览图${errorText(error)}`);
                }
            }
        } finally {
            toastr.clear(toast);
        }
    }

    // 上传期间柏宝绘可能已经整体替换过这个对象，必须重新取
    const root = getBbiSettings();
    if (!root) throw new Error('柏宝绘的设置不见了，导入已取消');
    if (!Array.isArray(root.nai.artistPresets)) root.nai.artistPresets = [];
    const list = root.nai.artistPresets;
    for (const item of writes) {
        const data = { name: item.name, prompt: item.entry.prompt, quality: item.entry.quality, negative: item.entry.negative };
        const current = item.action === 'overwrite' ? list.find(a => a.id === item.id) : null;
        if (current) {
            Object.assign(current, data);
            if (item.previewPath) current.previewPath = item.previewPath;
        } else {
            list.push(item.previewPath ? { id: item.id, ...data, previewPath: item.previewPath } : { id: item.id, ...data });
        }
    }

    await saveSettings();
    try {
        sessionStorage.setItem(
            PENDING_KEY,
            JSON.stringify({ ids: writes.map(item => item.id), added: counts.new, updated: counts.overwrite, skipped: counts.skip + counts.same, warnings }),
        );
    } catch {
        /* 无法记录时只是刷新后没有结果提示 */
    }
    location.reload();
}

/** 刷新后核对一遍，确认写入的条目都还在。 */
function reportPending() {
    let pending = null;
    try {
        pending = JSON.parse(sessionStorage.getItem(PENDING_KEY) || 'null');
        sessionStorage.removeItem(PENDING_KEY);
    } catch {
        return;
    }
    if (!pending) return;
    const ids = new Set(existingArtists().map(a => a.id));
    const missing = pending.ids.filter(id => !ids.has(id));
    if (missing.length) {
        toastr.error(`有 ${missing.length} 条没有保存成功，请再导入一次（同名会自动覆盖，不会重复）`, TITLE, { timeOut: 0, extendedTimeOut: 0 });
        return;
    }
    toastr.success(`新增 ${pending.added} 条，更新 ${pending.updated} 条，跳过 ${pending.skipped} 条`, `${TITLE}：完成`, { timeOut: 8000 });
    if (pending.warnings?.length) {
        toastr.warning(htmlLines(pending.warnings), '部分预览图没有导入', { timeOut: 0, extendedTimeOut: 0 });
    }
}

/* ================= 导出 ================= */

async function exportArtists(withPreviews) {
    const list = existingArtists();
    if (!list.length) {
        toastr.info('柏宝绘里还没有自己添加的画风（内置的不导出）', TITLE);
        return;
    }
    const artists = [];
    for (const a of list) {
        const item = { name: a.name, prompt: a.prompt || '', quality: a.quality || '', negative: a.negative || '' };
        if (withPreviews && a.previewPath) {
            try {
                const response = await fetch(a.previewPath, { cache: 'no-cache' });
                if (response.ok) item.preview = await blobToDataUrl(await response.blob());
            } catch {
                /* 预览图读不到就不带 */
            }
        }
        artists.push(item);
    }
    const data = { format: FILE_FORMAT, version: FILE_VERSION, exportedAt: new Date().toISOString(), artists };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    const a = el('a', { href: url, download: `柏宝绘画风_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.json` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    toastr.success(`已导出 ${artists.length} 条画风`, TITLE);
}

/* ================= 更新 ================= */

const REMOTE_MANIFEST_URL = 'https://raw.githubusercontent.com/Achilng/ST-BaiBai-Image-Importer/main/manifest.json';
const update = { current: '', latest: '', busy: false };

function extensionFolder() {
    const match = new URL(import.meta.url).pathname.match(/\/third-party\/([^/]+)\//);
    return match ? decodeURIComponent(match[1]) : 'ST-BaiBai-Image-Importer';
}

async function readVersion(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
        const response = await fetch(url, { cache: 'no-store', signal: controller.signal });
        if (!response.ok) return '';
        return String((await response.json())?.version ?? '').trim();
    } catch {
        return '';
    } finally {
        clearTimeout(timer);
    }
}

function isNewer(remote, local) {
    if (!remote || !local) return false;
    const a = remote.split('.').map(n => Number.parseInt(n, 10) || 0);
    const b = local.split('.').map(n => Number.parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
        if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
    }
    return false;
}

function renderUpdate() {
    const available = isNewer(update.latest, update.current);
    const version = document.getElementById('bbii-version');
    if (version) {
        version.textContent = update.current
            ? `当前版本 ${update.current}${available ? `，新版本 ${update.latest} 可以更新` : update.latest ? '，已是最新' : ''}`
            : '';
    }
    const button = document.getElementById('bbii-update-button');
    if (button) {
        button.classList.toggle('disabled', update.busy);
        button.classList.toggle('bbii-update-ready', available);
        button.querySelector('span').textContent = update.busy ? '正在更新…' : available ? `更新到 ${update.latest}` : '检查并更新';
    }
    const badge = document.getElementById('bbii-badge');
    if (badge) badge.hidden = !available;
}

async function checkForUpdate() {
    const [current, latest] = await Promise.all([
        readVersion(new URL('./manifest.json', import.meta.url).href),
        readVersion(`${REMOTE_MANIFEST_URL}?t=${Date.now()}`),
    ]);
    update.current = current;
    update.latest = latest;
    renderUpdate();
}

async function discoverIsGlobal(folder) {
    try {
        const response = await fetch('/api/extensions/discover', { headers: getCtx().getRequestHeaders(), cache: 'no-store' });
        if (!response.ok) return false;
        const list = await response.json();
        return list.find(item => item.name === `third-party/${folder}`)?.type === 'global';
    } catch {
        return false;
    }
}

/** 由酒馆服务器对扩展目录执行 git pull；不是用 git 装的扩展会失败。 */
async function performUpdate() {
    if (update.busy) return;
    update.busy = true;
    renderUpdate();
    const toast = toastr.info('正在从 GitHub 获取新版本…', TITLE, { timeOut: 0, extendedTimeOut: 0, tapToDismiss: false });
    try {
        const folder = extensionFolder();
        const response = await fetch('/api/extensions/update', {
            method: 'POST',
            headers: getCtx().getRequestHeaders(),
            body: JSON.stringify({ extensionName: folder, global: await discoverIsGlobal(folder) }),
        });
        if (response.status === 403) throw new Error('这个扩展装在所有用户共用的位置，只有管理员账号能更新。');
        if (!response.ok) {
            throw new Error(
                '更新失败。可能是酒馆连不上 GitHub，过一会儿再试；如果当初是复制文件夹装的，需要先在「管理扩展」里删掉它，再用「安装扩展」填仓库地址重新安装。',
            );
        }
        const result = await response.json();
        if (result.isUpToDate) {
            update.latest = update.current;
            toastr.success('已经是最新版本，不用更新。', TITLE);
            return;
        }
        toastr.success('更新完成，正在刷新页面…', TITLE);
        setTimeout(() => location.reload(), 800);
    } catch (error) {
        toastr.error(errorText(error), TITLE, { timeOut: 0, extendedTimeOut: 0 });
    } finally {
        toastr.clear(toast);
        update.busy = false;
        renderUpdate();
    }
}

/* ================= 扩展面板 ================= */

function updateStatus() {
    const status = document.getElementById('bbii-status');
    if (!status) return;
    status.textContent = getBbiSettings()
        ? `已检测到柏宝绘，当前有 ${existingArtists().length} 条自己添加的画风。`
        : '没有检测到柏宝绘：请先安装柏宝绘，并刷新一次页面。';
}

function mountPanel() {
    const fileInput = el('input', {
        type: 'file',
        multiple: true,
        accept: '.json,application/json,image/*',
        hidden: true,
        onchange: async () => {
            const files = [...fileInput.files];
            fileInput.value = '';
            if (!files.length) return;
            try {
                if (!getBbiSettings()) throw new Error('没有检测到柏宝绘的设置，请先安装柏宝绘并刷新一次页面');
                const { entries, problems } = await readSelection(files);
                if (!entries.length) {
                    toastr.warning(problems.length ? htmlLines(problems) : '文件里没有可导入的画风', TITLE, { timeOut: 0, extendedTimeOut: 0 });
                    return;
                }
                const plan = await showImportDialog(entries, problems);
                if (plan) await applyPlan(plan);
            } catch (error) {
                console.error(`[${TITLE}]`, error);
                toastr.error(errorText(error), TITLE);
            }
        },
    });
    const previewToggle = el('input', { type: 'checkbox', checked: true });

    const panel = el('div', { class: 'bbii-settings' }, [
        el('div', { class: 'inline-drawer' }, [
            el('div', { class: 'inline-drawer-toggle inline-drawer-header', onclick: updateStatus }, [
                el('b', { text: TITLE }),
                el('div', { class: 'inline-drawer-icon fa-solid fa-circle-chevron-down down' }),
            ]),
            el('div', { class: 'inline-drawer-content' }, [
                el('div', { id: 'bbii-status', class: 'bbii-status' }),
                el('div', { class: 'bbii-buttons' }, [
                    el('div', { class: 'menu_button menu_button_icon', onclick: () => fileInput.click() }, [
                        el('i', { class: 'fa-solid fa-file-import' }),
                        el('span', { text: '导入画风' }),
                    ]),
                    el('div', {
                        class: 'menu_button menu_button_icon',
                        onclick: () => exportArtists(previewToggle.checked).catch(error => toastr.error(errorText(error), TITLE)),
                    }, [el('i', { class: 'fa-solid fa-file-export' }), el('span', { text: '导出全部画风' })]),
                ]),
                el('label', { class: 'checkbox_label' }, [previewToggle, '导出时带上预览图（文件会大一些）']),
                el('small', {
                    class: 'bbii-hint',
                    text: '点「导入画风」选择 JSON 文件；有预览图文件的话，按住 Ctrl 把图片一起选中。导入前会先让你确认。',
                }),
                el('hr', { class: 'sysHR' }),
                el('div', { class: 'bbii-update' }, [
                    el('span', { id: 'bbii-version', class: 'bbii-version' }),
                    el('div', { id: 'bbii-update-button', class: 'menu_button menu_button_icon', onclick: () => void performUpdate() }, [
                        el('i', { class: 'fa-solid fa-rotate' }),
                        el('span', { text: '检查并更新' }),
                    ]),
                ]),
                fileInput,
            ]),
        ]),
    ]);
    panel.querySelector('.inline-drawer-header b').after(el('span', { id: 'bbii-badge', class: 'bbii-badge', text: '有更新', hidden: true }));
    document.getElementById('extensions_settings2')?.append(panel);
    updateStatus();
    renderUpdate();
}

jQuery(() => {
    mountPanel();
    const ctx = getCtx();
    ctx.eventSource.on(ctx.eventTypes.APP_READY, () => {
        updateStatus();
        reportPending();
        void checkForUpdate();
    });
});
