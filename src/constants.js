// The one place JS code gets the product name at run time. metadata.json, the schema, and the swell-prep tool and its wheel
// in the zip have to use the same one.
export const NAME = 'swell';
export const VERSION = '0.1.0';
// lrclib asks clients to name themselves, with a version and a homepage or email.
export const HOMEPAGE = 'https://github.com/KTibow/swell';
export const USER_AGENT = `${NAME} v${VERSION} (${HOMEPAGE})`;
