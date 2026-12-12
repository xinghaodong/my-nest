jest.mock('geotiff', () => ({}));
jest.mock('proj4', () => jest.fn());

import { classifyDockerTerrainError } from './terrain-tiles.helper';

describe('classifyDockerTerrainError (Windows & Linux compatibility)', () => {
    const image = 'tumgis/ctb-quantized-mesh';

    it('should detect missing docker CLI on Windows and Linux', () => {
        expect(classifyDockerTerrainError({ code: 'ENOENT', message: 'spawn docker ENOENT' }, image).code).toBe(
            'docker_missing',
        );
        expect(
            classifyDockerTerrainError(
                { stderr: "'docker' is not recognized as an internal or external command" },
                image,
            ).code,
        ).toBe('docker_missing');
        expect(
            classifyDockerTerrainError({ stderr: 'sh: 1: docker: command not found' }, image).code,
        ).toBe('docker_missing');
    });

    it('should detect stopped Docker daemon on Windows Docker Desktop', () => {
        const winErr = {
            stderr:
                'error during connect: Get "http://%2F%2F.%2Fpipe%2FdockerDesktopLinuxEngine/v1.45/info": open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.',
        };
        const res = classifyDockerTerrainError(winErr, image);
        expect(res.code).toBe('daemon_stopped');
        expect(res.reason).toContain('Docker Desktop');
        expect(res.reason).toContain('systemctl start docker');
    });

    it('should detect stopped Docker daemon and permission errors on Linux', () => {
        const linuxStopped = {
            stderr:
                'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?',
        };
        expect(classifyDockerTerrainError(linuxStopped, image).code).toBe('daemon_stopped');

        const linuxPerm = {
            stderr:
                'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock',
        };
        expect(classifyDockerTerrainError(linuxPerm, image).code).toBe('permission_denied');
    });

    it('should detect missing ctb-tile image', () => {
        const missingImg = {
            stderr: "Error: No such image: tumgis/ctb-quantized-mesh\nUnable to find image 'tumgis/ctb-quantized-mesh:latest' locally",
        };
        const res = classifyDockerTerrainError(missingImg, image);
        expect(res.code).toBe('image_missing');
        expect(res.reason).toContain(`docker pull ${image}`);
    });

    it('should detect command timeout', () => {
        expect(classifyDockerTerrainError({ killed: true, signal: 'SIGTERM' }, image).code).toBe('timeout');
    });
});
