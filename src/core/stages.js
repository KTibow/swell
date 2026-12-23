// A prepared song's stages, each in its own folder, so one can be measured or cleared across every song. The song's identity stays in tracks/.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {cacheDir, dataDir, listNames, readJson, STAGE_FOLDERS, writeJson} from './io.js';

export const STAGES = Object.keys(STAGE_FOLDERS);
export const stageDir = stage => dataDir('stages', STAGE_FOLDERS[stage]);
export const stagePath = (stage, file) => `${stageDir(stage)}/${GLib.path_get_basename(file)}`;

// Everything that can be measured. Models are shared by every song and only leave with the whole setup, so they have no clearing.
export const usagePaths = () => ({
    ...Object.fromEntries(STAGES.map(s => [s, stageDir(s)])), stems: dataDir('stems'),
    models: [cacheDir('models'), dataDir('runtime')],
});

export function folderSize(path) {
    let total = 0;
    try {
        const list = Gio.File.new_for_path(path).enumerate_children('standard::name,standard::size,standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        for (let info = list.next_file(null); info; info = list.next_file(null))
            total += info.get_file_type() === Gio.FileType.DIRECTORY ? folderSize(GLib.build_filenamev([path, info.get_name()])) : info.get_size();
        list.close(null);
    } catch (e) {
        if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
            console.warn(`storage: ${e.message}`);
    }
    return total;
}

// A stage's file says what happened: {state: 'done', ...}, or {state: 'none', reason} for a stage that ran and found nothing. No file means it hasn't got results, for
// whatever reason, so a song by one of your artists gets it done. Nothing else is ever going to look.
export const hasStage = (stage, file) => GLib.file_test(stagePath(stage, file), GLib.FileTest.EXISTS);

const remove = path => new Promise(resolve => {
    Gio.File.new_for_path(path).delete_async(GLib.PRIORITY_DEFAULT, null, (f, res) => {
        try {
            f.delete_finish(res);
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                console.warn(`storage: ${e.message}`);
        }
        resolve();
    });
});

// Words that nobody here worked out: timing done by hand on lrclib, and that a song is an instrumental.
const given = words => !!words?.lyrics?.instrumental || /word sync/.test(words?.made_by?.origin ?? '');

// One rule: your artists' songs always have every stage, so theirs is done again, and nobody else's is. Words that nobody here worked out stay.
export async function clearStage(stage) {
    const dir = stageDir(stage);
    for (const name of await listNames(dir)) {
        if (stage === 'words' && given(await readJson(`${dir}/${name}`)))
            continue;
        await remove(`${dir}/${name}`);
    }
}

// Deletes what's in stages/ under a name no stage has any more, after moving the words that nobody here worked out. In the shell, so a file at a time.
export async function dropOldStages() {
    const now = Object.values(STAGE_FOLDERS);
    for (const name of (await listNames(dataDir('stages'))).filter(n => !now.includes(n))) {
        const path = dataDir('stages', name);
        for (const file of await listNames(path)) {
            const words = name.startsWith('words') ? await readJson(`${path}/${file}`) : null;
            if (given(words) && !hasStage('words', file))
                await writeJson(stagePath('words', file), words);
            await remove(`${path}/${file}`);
        }
        await remove(path);
    }
}

// Whether a stage holds results, as opposed to notes that there are none.
const NOTE_MAX = 200;       // bytes
export function holdsResults(path) {
    let list;
    try {
        list = Gio.File.new_for_path(path).enumerate_children('standard::size', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    } catch (e) {
        return false;
    }
    let found = false;
    for (let info = list.next_file(null); info && !found; info = list.next_file(null))
        found = info.get_size() > NOTE_MAX;
    list.close(null);
    return found;
}

// Kept stems aren't a stage: a song is complete without one, so these really are just deleted.
export function deleteFolderFiles(path) {
    let list;
    try {
        list = Gio.File.new_for_path(path).enumerate_children('standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    } catch (e) {
        return;
    }
    for (let info = list.next_file(null); info; info = list.next_file(null))
        Gio.File.new_for_path(GLib.build_filenamev([path, info.get_name()])).delete(null);
    list.close(null);
}
