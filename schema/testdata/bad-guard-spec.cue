// A transition whose guard has no spec in the overlay.
package spectron

bad: base & {chart: config: states: c: on: go: [{target: "b", guard: "isOdd"}]}
