import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_DESCRIPTION, APP_VERSION } from '../../src/app-info.js';
import { BANNER, HELP_TEXT, parseCli } from '../../src/cli.js';

describe('BANNER', () => {
  it('includes the current app version in the startup logo', () => {
    expect(BANNER).toContain(`v${APP_VERSION}`);
  });
});

describe('parseCli', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function mockExit() {
    return vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
  }

  it('returns defaults when no arguments are given', () => {
    const result = parseCli([]);
    expect(result.command).toBe('tui');
    expect(result.source).toBeUndefined();
    expect(result.port).toBe(19877);
    expect(result.portExplicit).toBe(false);
    expect(result.open).toBe(true);
    expect(result.forceUpdate).toBe(false);
    expect(result.configPath).toBeUndefined();
  });

  it('keeps TUI and headless invocation compatible', () => {
    expect(
      parseCli(['https://skills.example.com', '--update', '--config', 'skills.yml']),
    ).toMatchObject({
      command: 'tui',
      source: 'https://skills.example.com',
      forceUpdate: true,
      configPath: 'skills.yml',
    });
    expect(parseCli([])).toMatchObject({ command: 'tui', source: undefined });
  });

  it('parses the UI source, ephemeral port, browser preference and update flag', () => {
    expect(parseCli(['ui', './bundle', '--port=0', '--no-open', '--update'])).toMatchObject({
      command: 'ui',
      source: './bundle',
      port: 0,
      portExplicit: true,
      open: false,
      forceUpdate: true,
    });
    expect(parseCli(['ui'])).toMatchObject({
      command: 'ui',
      port: 19877,
      portExplicit: false,
      open: true,
    });
  });

  it.each([
    ['ui', '--config', 'skills.yml'],
    ['ui', 'one', 'two'],
    ['ui', '--port=-1'],
    ['ui', '--port=65536'],
    ['ui', '--port=1.5'],
    ['--no-open'],
    ['--port=0'],
  ])('rejects incompatible/invalid arguments: %s', (...args) => {
    expect(() => parseCli(args)).toThrow();
  });

  it('takes the first positional argument as the source', () => {
    expect(parseCli(['https://skills.example.com', 'extra']).source).toBe(
      'https://skills.example.com',
    );
  });

  it('parses --update and --no-update', () => {
    expect(parseCli(['src', '--update']).forceUpdate).toBe(true);
    expect(parseCli(['src', '--update', '--no-update']).forceUpdate).toBe(false);
  });

  it('preserves explicit boolean values for --update', () => {
    expect(parseCli(['src', '--update=true']).forceUpdate).toBe(true);
    expect(parseCli(['src', '--update=false']).forceUpdate).toBe(false);
    expect(parseCli(['src', '--update', 'true']).forceUpdate).toBe(true);
    expect(parseCli(['src', '--update', 'false']).forceUpdate).toBe(false);

    const separated = parseCli(['--update', 'false', 'src']);
    expect(separated.forceUpdate).toBe(false);
    expect(separated.source).toBe('src');
  });

  it('parses --config and its -c short flag', () => {
    expect(parseCli(['src', '--config', 'ai-skills.yml']).configPath).toBe('ai-skills.yml');
    expect(parseCli(['src', '--config=ai-skills.yml']).configPath).toBe('ai-skills.yml');
    expect(parseCli(['src', '-c', 'other.yml']).configPath).toBe('other.yml');
    expect(parseCli(['src', '-c=ai-skills.yml']).configPath).toBe('ai-skills.yml');
    expect(parseCli(['tests/fixtures/valid-bundle', '-c=mocks/test-config.yml']).configPath).toBe(
      'mocks/test-config.yml',
    );
  });

  it('treats --config without a value as unset', () => {
    expect(parseCli(['src', '--config']).configPath).toBeUndefined();
  });

  it('rejects unknown flags with an error, help text, and exit 1', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    mockExit();
    expect(() => parseCli(['--verbose', 'src', '--update'])).toThrow('exit 1');
    expect(() => parseCli(['--conf', 'install.yml', 'https://skills.example.com'])).toThrow('exit 1');
    expect(error).toHaveBeenCalledWith(expect.stringContaining('--conf'));
    expect(String(log.mock.calls[0]?.[0])).toContain(HELP_TEXT);
  });

  it('stops normalizing arguments after --', () => {
    const dashed = parseCli(['--config', 'install.yml', '--', '-c=bundle']);
    expect(dashed.configPath).toBe('install.yml');
    expect(dashed.source).toBe('-c=bundle');

    const boolLike = parseCli(['--', '--update', 'true']);
    expect(boolLike.forceUpdate).toBe(false);
    expect(boolLike.source).toBe('--update');
  });

  it('prints the version and exits 0 on --version', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    mockExit();
    expect(() => parseCli(['--version'])).toThrow('exit 0');
    expect(() => parseCli(['--version=true'])).toThrow('exit 0');
    expect(log).toHaveBeenCalledWith(APP_VERSION);
  });

  it('does not treat --version false as a version request', () => {
    const exit = mockExit();
    const result = parseCli(['--version', 'false', 'src']);
    expect(exit).not.toHaveBeenCalled();
    expect(result.source).toBe('src');
    expect(result.forceUpdate).toBe(false);
  });

  it('prints the description and help text and exits 0 on --help', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    mockExit();
    expect(() => parseCli(['--help'])).toThrow('exit 0');
    const output = String(log.mock.calls[0]?.[0]);
    expect(output).toContain(APP_DESCRIPTION);
    expect(output).toContain(HELP_TEXT);
  });

  it('explicit help takes priority over UI dispatch and incompatible flags', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exit = mockExit();
    expect(() => parseCli(['ui', '--help', '--config', 'skills.yml'])).toThrow('exit 0');
    expect(exit).toHaveBeenCalledWith(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Usage'));
  });

  it('explicit version exits before UI dispatch', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exit = mockExit();
    expect(() => parseCli(['ui', '--version'])).toThrow('exit 0');
    expect(exit).toHaveBeenCalledWith(0);
    expect(log).toHaveBeenCalledWith(APP_VERSION);
  });

  it('showHelp prints help without exiting', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const exit = mockExit();
    parseCli(['src']).showHelp();
    expect(exit).not.toHaveBeenCalled();
    expect(String(log.mock.calls[0]?.[0])).toContain(HELP_TEXT);
  });
});
