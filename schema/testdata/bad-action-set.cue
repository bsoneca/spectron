// An action that sets a field the context does not have.
package spectron

bad: base & {actions: bump: [{set: {nosuch: 1}}]}
