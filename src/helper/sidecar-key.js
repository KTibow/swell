#!/usr/bin/gjs -m
// What swell-prep asks about sidecars, so it and the extension can't disagree on what a song is called.
//   sidecar-key.js ARTIST TITLE              the key a new sidecar for this song goes under
//   sidecar-key.js find ARTIST TITLE LENGTH  the path of a sidecar this song already has, under any credit, or nothing
//   sidecar-key.js link PATH                 makes a finished sidecar findable under all its credits
//   sidecar-key.js same-audio ID ARTIST TITLE LENGTH  the sidecar already made from this video, now also filed under this song, or nothing
import {ARGS} from './args.js';
import {adoptSameAudio, alreadyPrepared, linkSidecar, sidecarKey} from '../core/sidecar.js';

const [first, ...rest] = ARGS;
if (first === 'find') {
    print((await alreadyPrepared(rest[0], rest[1], parseFloat(rest[2]) || 0)) ?? '');
} else if (first === 'same-audio') {
    print((await adoptSameAudio(rest[0], rest[1], rest[2], parseFloat(rest[3]) || 0)) ?? '');
} else if (first === 'link') {
    await linkSidecar(rest[0]);
} else {
    print(sidecarKey(first, rest[0]));
}
