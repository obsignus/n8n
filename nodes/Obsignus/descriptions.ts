import type { INodeProperties } from 'n8n-workflow';

export const properties: INodeProperties[] = [
	{
		displayName: 'Resource',
		name: 'resource',
		type: 'options',
		noDataExpression: true,
		options: [
			{ name: 'File', value: 'file' },
			{ name: 'Account', value: 'account' },
		],
		default: 'file',
	},
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['file'] } },
		options: [
			{
				name: 'Time-Stamp',
				value: 'timestamp',
				description:
					'Give a file a qualified electronic time stamp, sending only its SHA-256 hash, or a PDF to time-stamp inside it',
				action: 'Give a file a time stamp',
			},
			{
				name: 'Verify',
				value: 'verify',
				description:
					'Check a proof bundle, a time-stamped PDF, an .asics envelope or a .tsr proof: whether the file is unchanged, since when, and whether the time stamp is qualified',
				action: 'Verify the time stamp of a file',
			},
		],
		default: 'timestamp',
	},
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['account'] } },
		options: [
			{
				name: 'Get Quota',
				value: 'getQuota',
				description:
					'Get the time stamps the API key may still make and until when, or for a test key the test time stamps left today',
				action: 'Get the quota of the API key',
			},
		],
		default: 'getQuota',
	},

	// Time-Stamp
	{
		displayName: 'Input Binary Field',
		name: 'binaryPropertyName',
		type: 'string',
		required: true,
		default: 'data',
		description: 'The name of the input binary field that holds the file to time-stamp',
		displayOptions: { show: { resource: ['file'], operation: ['timestamp'] } },
	},
	{
		displayName: 'Time-Stamped PDF',
		name: 'timestampedPdf',
		type: 'boolean',
		default: false,
		description:
			'Whether to send the PDF itself, of up to 25 MB, so that it comes back with the time stamp inside it. Otherwise only the SHA-256 hash of the file and its name are sent, whatever the type and size of the file.',
		displayOptions: { show: { resource: ['file'], operation: ['timestamp'] } },
	},

	// Verify
	{
		displayName: 'Input Binary Field',
		name: 'binaryPropertyName',
		type: 'string',
		required: true,
		default: 'data',
		description:
			'The name of the input binary field that holds what to verify: an Obsignus proof bundle (.zip) as it is, a time-stamped PDF, an .asics envelope or a .tsr proof',
		displayOptions: { show: { resource: ['file'], operation: ['verify'] } },
	},
	{
		displayName: 'Document Binary Field',
		name: 'documentBinaryPropertyName',
		type: 'string',
		default: '',
		placeholder: 'document',
		description:
			'For a proof bundle of a hash or a .tsr proof: the binary field of the same item that holds the file it time-stamps. Only the SHA-256 hash of that file is sent. Leave it empty when the bundle also holds that file.',
		displayOptions: { show: { resource: ['file'], operation: ['verify'] } },
	},

	{
		displayName: 'Options',
		name: 'options',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: { show: { resource: ['file'], operation: ['timestamp'] } },
		options: [
			{
				displayName: 'Attestation Language',
				name: 'language',
				type: 'options',
				options: [
					{ name: 'English', value: 'en' },
					{ name: 'French', value: 'fr' },
				],
				default: 'en',
				description:
					'The language of attestation.txt in the proof bundle. Without this option, the language of the Obsignus account.',
			},
			{
				displayName: 'Put Proof Bundle in Field',
				name: 'outputBinaryPropertyName',
				type: 'string',
				default: 'data',
				description:
					'The name of the output binary field for the proof bundle. The other binary fields of the item are kept.',
			},
		],
	},
];
