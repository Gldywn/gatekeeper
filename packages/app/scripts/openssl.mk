# The app links OpenSSL statically and ships no external engines or providers.
# Its defaults otherwise point into Cargo's build directory.
override ENGINESDIR = /dev/null
override MODULESDIR = /dev/null
