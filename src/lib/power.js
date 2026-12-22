// What the power situation means. Pure JS, so tests run it under plain gjs.
export const KEEP_LEVEL = 30;   // percent: below this, preparing stops even with "Keep preparing on battery" on

// {onBattery, percentage, profile} are all defaults on a desktop with no battery, which then never pauses.
export const prepPaused = ({onBattery, percentage}, keepOn) => !!onBattery && (!keepOn || (percentage !== null && percentage < KEEP_LEVEL));
export const saveVisuals = ({onBattery, profile}, setting) => !!setting && (!!onBattery || profile === 'power-saver');
