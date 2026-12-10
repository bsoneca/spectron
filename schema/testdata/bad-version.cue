// Only pronto's schema refuses this: a machine's setup version is a positive integer.
package spectron

bad: base & {chart: setup: version: 0}
