import { cp, rm } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const defaultSourceDir = resolve(scriptDirectory, '../../public');
const defaultDestinationDir = resolve(scriptDirectory, '../desktop-frontend');

const hostedVideoAssets = new Set([
    'assets/videos/white-stars.mp4',
    'assets/videos/blue-weightless.mp4',
    'assets/videos/green-lense-glare.mp4',
    'assets/videos/orange-hexagons.mp4',
    'assets/videos/pink-hearts.mp4',
    'assets/videos/purple-fiber.mp4',
    'assets/videos/purple-lense-glare.mp4',
]);

export async function stageDesktopFrontend({
    sourceDir = defaultSourceDir,
    destinationDir = defaultDestinationDir,
} = {}) {
    const source = resolve(sourceDir);
    const destination = resolve(destinationDir);
    if (source === destination) {
        throw new Error('Desktop frontend source and destination must be different.');
    }

    await rm(destination, { recursive: true, force: true });
    await cp(source, destination, {
        recursive: true,
        filter: sourcePath => {
            const relativePath = relative(source, sourcePath).split(sep).join('/');
            return !hostedVideoAssets.has(relativePath);
        },
    });
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && pathToFileURL(invokedPath).href === import.meta.url) {
    stageDesktopFrontend().catch(error => {
        console.error('Could not stage the Tauri frontend:', error);
        process.exitCode = 1;
    });
}
