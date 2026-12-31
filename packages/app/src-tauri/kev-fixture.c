// Stands in for the Kev helper in tests: the same limits, channel and framing with canned
// answers. A test holds or fails a phase through a file beside the installation, or names a
// failure in the statement. Each start adds its process id to `starts` there.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../kev/confine.h"

static char line[1 << 22], root[4096], path[4200];

static const char *beside(const char *name) {
    snprintf(path, sizeof path, "%s/../%s", root, name);
    return path;
}

static void note(const char *name) {
    FILE *file = fopen(beside(name), "a");
    if (!file) exit(1);
    fprintf(file, "%d\n", getpid());
    fclose(file);
}

static void hold(const char *name) {
    while (!access(beside(name), F_OK)) usleep(10000);
}

// Like the helper, it answers the questions of the request and no other.
static void score(FILE *out) {
    static const char *names[] = {"identity", "company", "money", "secret", "unknown"};
    const char *asked = strstr(line, "\"questions\":"), *comma = "";
    fputc('{', out);
    for (int i = 0; asked && i < 5; i++) {
        char name[16];
        snprintf(name, sizeof name, "\"%s\":", names[i]);
        if (!strstr(asked, name)) continue;
        fprintf(out, "%s%s0.25", comma, name);
        comma = ",";
    }
    fputc('}', out);
}

int main(void) {
    FILE *in = fdopen(3, "r"), *out = fdopen(dup(3), "w");
    if (confine() || !in || !out || !fgets(line, sizeof line, in) ||
        sscanf(line, "{\"model\":\"%4000[^\"]", root) != 1)
        return 1;
    note("starts");
    hold("slow-init");
    if (!access(beside("fail-init"), F_OK)) return 1;
    fputs("{\"protocol\":1,\"limit\":8192}\n", out);
    fflush(out);
    while (fgets(line, sizeof line, in)) {
        if (strstr(line, "fixture_crash")) return 9;
        if (strstr(line, "fixture_hang")) {
            note("hangs");
            while (1) pause();
        }
        char *id = strstr(line, "\"id\":");
        if (!id) return 1;
        fprintf(out, "{\"id\":%ld,\"value\":", strtol(id + 5, NULL, 10));
        if (strstr(line, "\"score\":true")) score(out);
        else fputs("100", out);
        fputs("}\n", out);
        fflush(out);
    }
    hold("slow-exit");
    return 0;
}
