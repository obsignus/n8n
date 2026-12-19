import type {
	IAuthenticateGeneric,
	Icon,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

export class ObsignusApi implements ICredentialType {
	name = 'obsignusApi';

	displayName = 'Obsignus API';

	icon: Icon = {
		light: 'file:../nodes/Obsignus/obsignus.svg',
		dark: 'file:../nodes/Obsignus/obsignus.dark.svg',
	};

	documentationUrl = 'https://github.com/obsignus/n8n#credentials';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			placeholder: 'obs_live_…',
			description:
				'Your Obsignus API key. It starts with obs_live_, or obs_test_ for free test time stamps with no value as proof. Create it in the API tab of your Obsignus dashboard: it is shown only once.',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
			},
		},
	};

	// Reading the quota is free: it checks the key without using a time stamp.
	test: ICredentialTestRequest = {
		request: {
			baseURL: 'https://api.obsignus.com/v1',
			url: '/quota',
			method: 'GET',
		},
	};
}
