'use strict'

const nodeify = (promise, cb) => {

  if (!cb) {
    return promise.then((response)=> response.data)
  }

  // The two-argument form of .then attaches the rejection handler to the
  // request promise only. Chaining .catch() after the success handler would
  // also catch an exception thrown by cb itself, which then invoked cb a
  // second time with its own error.
  return promise.then((response) => {
    cb(null, response.data)
  }, (error) => {
    cb(error, null)
  })
}

module.exports = nodeify
