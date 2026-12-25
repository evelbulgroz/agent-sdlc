export function implementationCompletionActionSchema() {
	return {
		type: 'object',
		additionalProperties: false,
		required: ['kind', 'summary'],
		properties: {
			kind: { type: 'string', enum: ['complete'] },
			summary: { type: 'string' },
		},
	};
}
