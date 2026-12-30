import path from 'node:path';

// Redirect both Rho's platform-native configuration and Clab's discovery paths.
export function fixtureEnv(root, clabDir = path.join(root, 'Clab')) {
  return { APPDATA: root, HOME: root, XDG_CONFIG_HOME: root, CLAB_DATA_DIR: clabDir };
}

export function isolateConfig(t, root, clabDir) {
  for (const [name, value] of Object.entries(fixtureEnv(root, clabDir))) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
}
