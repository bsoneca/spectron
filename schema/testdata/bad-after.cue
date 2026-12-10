// A pronto chart may hold timers; spectron does not read them and says so.
package spectron

bad: base & {chart: config: states: a: after: "1000": {target: "b"}}
