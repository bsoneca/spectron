// Only pronto's schema refuses this: an event's tier is omnishell or mecha; "outside" is spectron's name for the lowered tier.
package spectron

bad: base & {chart: setup: types: events: extra: {tier: "outside", payload: {type: "object", fields: {}}}}
