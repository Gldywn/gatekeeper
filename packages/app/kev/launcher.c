// Fixed entry of the Kev helper: an embedded, isolated CPython that runs only the bundled
// entry script. It takes no arguments and reads no Python setting from its environment.
#define PY_SSIZE_T_CLEAN
#include <Python.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "confine.h"

extern char **environ;

// The only environment the interpreter sees: offline, HOME read-only so nothing caches.
static char tmpdir[PATH_MAX + 8] = "TMPDIR=";
static char *ENVIRONMENT[] = {
    "HOME=/var/empty",
    "HF_HUB_OFFLINE=1",
    "HF_HUB_DISABLE_TELEMETRY=1",
    "HF_HUB_DISABLE_IMPLICIT_TOKEN=1",
    "TRANSFORMERS_OFFLINE=1",
    // Without it Python's tempfile falls back to /tmp, then to the working directory.
    tmpdir,
    NULL,
};

static int fail(const char *what) {
  fprintf(stderr, "gatekeeper-kev: %s\n", what);
  return 70;
}

static int append(PyWideStringList *list, const char *contents, const char *tail) {
  char path[PATH_MAX];
  if (snprintf(path, sizeof path, "%s%s", contents, tail) >= (int)sizeof path) return -1;
  wchar_t *wide = Py_DecodeLocale(path, NULL);
  if (!wide) return -1;
  PyStatus status = PyWideStringList_Append(list, wide);
  PyMem_RawFree(wide);
  return PyStatus_Exception(status) ? -1 : 0;
}

static PyStatus set(PyConfig *config, wchar_t **field, const char *contents, const char *tail) {
  char path[PATH_MAX];
  if (snprintf(path, sizeof path, "%s%s", contents, tail) >= (int)sizeof path)
    return PyStatus_Error("path too long");
  return PyConfig_SetBytesString(config, field, path);
}

int main(int argc, char **argv) {
  (void)argv;
  if (argc != 1) {
    fputs("gatekeeper-kev takes no arguments\n", stderr);
    return 64;
  }

  if (confine() != 0) return fail("cannot confine the process");

  // The bundle is located from the running executable, never from argv, PATH or the
  // working directory, so the helper keeps working wherever the bundle is moved.
  char found[PATH_MAX], executable[PATH_MAX], contents[PATH_MAX];
  uint32_t size = sizeof found;
  if (_NSGetExecutablePath(found, &size) != 0 || !realpath(found, executable))
    return fail("cannot locate the executable");
  strcpy(contents, executable);
  for (int i = 0; i < 2; i++) {
    char *slash = strrchr(contents, '/');
    if (!slash || slash == contents) return fail("unexpected bundle layout");
    *slash = '\0';
  }

  // The per-user private temporary folder; inside an app sandbox, the container's own.
  size_t room = sizeof tmpdir - strlen("TMPDIR=");
  size_t need = confstr(_CS_DARWIN_USER_TEMP_DIR, tmpdir + strlen("TMPDIR="), room);
  if (need == 0 || need > room) return fail("cannot locate the temporary folder");
  environ = ENVIRONMENT;
  // Libraries try relative paths against the working directory before anything else.
  if (chdir("/") != 0) return fail("cannot leave the working directory");

  PyPreConfig preconfig;
  PyPreConfig_InitIsolatedConfig(&preconfig);
  preconfig.utf8_mode = 1;
  PyStatus status = Py_PreInitialize(&preconfig);
  if (PyStatus_Exception(status)) Py_ExitStatusException(status);

  PyConfig config;
  PyConfig_InitIsolatedConfig(&config);
  config.site_import = 0;
  config.user_site_directory = 0;
  config.safe_path = 1;
  config.write_bytecode = 0;
  config.parse_argv = 0;
  config.module_search_paths_set = 1;
  if (append(&config.module_search_paths, contents, "/Resources/python/lib/python3.13") ||
      append(&config.module_search_paths, contents,
             "/Resources/python/lib/python3.13/lib-dynload") ||
      append(&config.module_search_paths, contents,
             "/Resources/python/lib/python3.13/site-packages")) {
    PyConfig_Clear(&config);
    return fail("cannot set the module search path");
  }
  char *args[] = {executable};
  status = PyConfig_SetBytesArgv(&config, 1, args);
  if (!PyStatus_Exception(status)) status = set(&config, &config.home, contents, "/Resources/python");
  if (!PyStatus_Exception(status))
    status = PyConfig_SetBytesString(&config, &config.executable, executable);
  if (!PyStatus_Exception(status))
    status = PyConfig_SetBytesString(&config, &config.program_name, executable);
  if (!PyStatus_Exception(status))
    status = set(&config, &config.run_filename, contents, "/Resources/gatekeeper_kev.py");
  if (!PyStatus_Exception(status)) status = Py_InitializeFromConfig(&config);
  PyConfig_Clear(&config);
  if (PyStatus_Exception(status)) Py_ExitStatusException(status);
  return Py_RunMain();
}
