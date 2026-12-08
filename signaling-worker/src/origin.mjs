const PREVIEW_ORIGIN = /^https:\/\/eclyrics--desktop-app-review-[a-z0-9-]+\.web\.app$/;

export function isAllowedOrigin(origin, configuredOrigins = '') {
    const allowed = configuredOrigins.split(',').map(value => value.trim());
    return allowed.includes(origin) || PREVIEW_ORIGIN.test(origin);
}
