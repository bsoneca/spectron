// A chart field pronto's schema does not know: startIn belongs to the overlay (spectron's own closed config refuses it too).
package spectron

bad: base & {chart: config: startIn: ["a"]}
