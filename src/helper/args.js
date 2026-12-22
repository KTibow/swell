// The arguments, without the "--" that whoever runs these puts in front. gjs reads its own options from anywhere on the line, so a YouTube ID like
// -ODFVbWTlCI crashed it, and only a "--" stops it looking.
export const ARGS = ARGV[0] === '--' ? ARGV.slice(1) : ARGV;
