// Monthly cost budget with email alerts for the Solace resource group.
// Deploy:
//   az deployment group create -g solace-rg -f infra/budget.bicep \
//     -p amount=25 contactEmails='["you@example.com"]'
targetScope = 'resourceGroup'

@description('Monthly budget in the billing currency (USD).')
param amount int = 25

@description('Who gets the alert emails.')
param contactEmails array

@description('First day of the current month, yyyy-MM-01. Defaults to this month.')
param startDate string = '${utcNow('yyyy-MM')}-01'

param budgetName string = 'solace-monthly'

resource budget 'Microsoft.Consumption/budgets@2023-11-01' = {
  name: budgetName
  properties: {
    category: 'Cost'
    amount: amount
    timeGrain: 'Monthly'
    timePeriod: {
      startDate: startDate
    }
    notifications: {
      actual50: {
        enabled: true
        operator: 'GreaterThanOrEqualTo'
        threshold: 50
        thresholdType: 'Actual'
        contactEmails: contactEmails
      }
      actual80: {
        enabled: true
        operator: 'GreaterThanOrEqualTo'
        threshold: 80
        thresholdType: 'Actual'
        contactEmails: contactEmails
      }
      actual100: {
        enabled: true
        operator: 'GreaterThanOrEqualTo'
        threshold: 100
        thresholdType: 'Actual'
        contactEmails: contactEmails
      }
      forecast100: {
        enabled: true
        operator: 'GreaterThanOrEqualTo'
        threshold: 100
        thresholdType: 'Forecasted'
        contactEmails: contactEmails
      }
    }
  }
}

output budgetId string = budget.id
